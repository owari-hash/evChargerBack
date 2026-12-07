import {
  canMerchantAccessStation,
  connectorCodeMap,
  toConnectorLookup,
} from '../src/services/partnerConnectorCode';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

// --- station restrictions ----------------------------------------------------
const meta = { _id: '65a1f0c2e4b0a1b2c3d4e5f6', cpId: 'META' };
assert(canMerchantAccessStation(undefined, meta), 'no restriction → every station');
assert(canMerchantAccessStation([], meta), 'empty list → every station');
assert(canMerchantAccessStation(['META'], meta), 'listed by cpId');
assert(canMerchantAccessStation(['65a1f0c2e4b0a1b2c3d4e5f6'], meta), 'listed by database id');
assert(!canMerchantAccessStation(['GLORY'], meta), 'other station only → refused');

// --- code map ------------------------------------------------------------------
const codes = connectorCodeMap([
  { connectorId: 0, code: 'ZZZZZZ' },
  { connectorId: 1, code: 'CXQ57S' },
  { connectorId: 2, code: 'SARC8X' },
  { connectorId: 3, code: null },
]);
assert(codes.get(1) === 'CXQ57S' && codes.get(2) === 'SARC8X', 'guns 1 and 2 keep their sticker codes');
assert(!codes.has(0), 'connector 0 (the station) never maps to a code');
assert(!codes.has(3), 'a gun without a code is left out');

// --- lookup response -------------------------------------------------------------
const view = {
  id: '65a1f0c2e4b0a1b2c3d4e5f6',
  cpId: 'META',
  name: 'МЕТА ЦЕНТР',
  address: 'Улаанбаатар',
  latitude: 47.91,
  longitude: 106.88,
  parkId: 'PRK-META',
  parkName: 'МЕТА ЦЕНТР',
  isOnline: true,
  tariffPerKwh: 850,
  tariff: { id: 'T1', price_now: 850 },
  connectors: [
    { connectorId: 1, code: 'CXQ57S', type: 'CCS2', status: 'Available' },
    { connectorId: 2, code: 'SARC8X', type: 'GBT', status: 'Charging' },
  ],
};
const hit = toConnectorLookup(view, 2, 'SARC8X');
assert(hit !== null, 'gun B resolves');
assert(hit!.cpId === 'META' && hit!.connectorId === 2, 'returns the cpId + connectorId that /sessions/start takes');
assert(hit!.connector.status === 'Charging' && hit!.connector.code === 'SARC8X', 'carries the gun status and code');
assert(hit!.station.name === 'МЕТА ЦЕНТР' && hit!.tariffPerKwh === 850, 'station name and price included');
assert(!('connectors' in hit!.station), 'station summary does not repeat every gun');
assert(toConnectorLookup(view, 5, 'XXXXXX') === null, 'a gun missing from the view → null (route answers 404)');

console.log('partner-connector-code: all passed');
process.exit(0);
