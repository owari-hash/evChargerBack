import { isPartnerStationId, isPartnerTxId, toPartnerStation, toPartnerTariff } from '../src/driver/partner';
import { ocpiDriverTxId } from '../src/services/ocpi.service';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

// --- driver transaction ids -------------------------------------------------
assert(ocpiDriverTxId('4471') === -4471, 'numeric session id → negative of itself');
assert(ocpiDriverTxId('abc-123') < 0, 'non-numeric session id → negative hash');
assert(ocpiDriverTxId('abc-123') === ocpiDriverTxId('abc-123'), 'hash is stable');
assert(ocpiDriverTxId('0') < 0, 'session "0" still negative (not zero)');
assert(isPartnerTxId(-4471) && !isPartnerTxId(4471), 'negative ids are partner sessions');
assert(isPartnerStationId('ocpi-BUURCH_001') && !isPartnerStationId('65a1f0c2e4b0a1b2c3d4e5f6'), 'station id prefix');

// --- tariffs: excl. VAT in, incl. VAT out ------------------------------------
const tou = toPartnerTariff([
  { price_components: [{ type: 'ENERGY', price: 809.0909, vat: 10 }], restrictions: { start_time: '06:00', end_time: '18:00' } },
  { price_components: [{ type: 'ENERGY', price: 900, vat: 10 }], restrictions: { start_time: '18:00', end_time: '22:00' } },
  { price_components: [{ type: 'ENERGY', price: 627.2727, vat: 10 }], restrictions: { start_time: '22:00', end_time: '06:00' } },
]);
assert(tou.zones.length === 3, 'three time-of-day zones');
assert(tou.zones.map((z) => z.tariffPerKwh).join() === '890,990,690', 'docs example prices incl. VAT: 890/990/690');
assert(tou.zones[2]!.startMinute === 22 * 60 && tou.zones[2]!.endMinute === 6 * 60, 'night zone crosses midnight');

const flat = toPartnerTariff([{ price_components: [{ type: 'ENERGY', price: 1000, vat: 10 }] }]);
assert(flat.flat === 1100 && flat.zones.length === 0, 'unrestricted element is the flat rate');

// --- a location like NEV Buurch 01 -------------------------------------------
const evse = (n: number, status: string) => ({
  uid: `BUURCH_001-${n}`,
  evse_id: `MN*CHR*E16*${n}`,
  status,
  connectors: [{ id: '1', standard: 'GBT_DC', max_electric_power: 60000, tariff_ids: ['plan-1'] }],
});
const loc = {
  locationId: 'BUURCH_001',
  name: 'NEV Buurch 01',
  address: 'Эрдэнэсант',
  coordinates: { latitude: '47.9', longitude: '106.9' },
  evses: [evse(1, 'AVAILABLE'), evse(2, 'CHARGING')],
};
const s = toPartnerStation(loc, new Map([['plan-1', flat]]));
assert(s.id === 'ocpi-BUURCH_001' && s.partner === true, 'prefixed id, flagged partner');
assert(s.latitude === 47.9 && s.longitude === 106.9, 'string coordinates parsed');
assert(s.connectors.length === 2 && s.connectors[1]!.connectorId === 2, 'one connector per EVSE, numbered 1..n');
assert(s.connectors[0]!.status === 'Available' && s.connectors[1]!.status === 'Charging', 'EVSE statuses mapped');
assert(s.connectors[0]!.type === 'GBT' && s.connectors[0]!.powerKw === 60, 'GBT_DC 60 kW');
assert(s.connectors[0]!.label === 'MN*CHR*E16*1', 'EVSE id shown as gun label');
assert(s.availability === 'available' && s.availableConnectors === 1, '1 of 2 free → available');
assert(s.tariffPerKwh === 1100, 'price incl. VAT from the plug’s tariff');

const dark = toPartnerStation({ ...loc, evses: [evse(1, 'UNKNOWN'), evse(2, 'UNKNOWN')] }, new Map());
assert(dark.availability === 'offline' && !dark.isOnline, 'all UNKNOWN → offline');

const broken = toPartnerStation({ ...loc, evses: [evse(1, 'OUTOFORDER'), evse(2, 'CHARGING')] }, new Map());
assert(broken.availability === 'busy' && broken.connectors[0]!.availability === 'Inoperative', 'OUTOFORDER → inoperative, station busy');

console.log('partner-stations: all passed');
process.exit(0);
