/**
 * Partner-side helpers for the short code printed on a connector's QR sticker
 * (`eplug.mn/c/K7M4Q2`, see lib/connectorCode).
 *
 * A partner app that scans an Eplug sticker only has that code. These helpers
 * turn it into the `cpId` + `connectorId` pair that `POST /partner/sessions/start`
 * takes, while keeping the merchant's station restrictions in force.
 */

/**
 * Same rule as the `GET /partner/stations` filter: an empty list means every
 * station; otherwise the station must be listed by `cpId` or by database id.
 */
export function canMerchantAccessStation(
  allowedStations: readonly string[] | undefined | null,
  station: { _id: unknown; cpId: string },
): boolean {
  if (!allowedStations || allowedStations.length === 0) return true;
  return allowedStations.includes(station.cpId) || allowedStations.includes(String(station._id));
}

/**
 * connectorId → sticker code for one station. Connector 0 (the station itself
 * in OCPP) never carries a code, and older rows may not have one yet.
 */
export function connectorCodeMap(
  connectors: readonly { connectorId: number; code?: string | null }[],
): Map<number, string> {
  const map = new Map<number, string>();
  for (const c of connectors) {
    if (c.connectorId > 0 && c.code) map.set(c.connectorId, c.code);
  }
  return map;
}

interface StationViewLike {
  id: string;
  cpId: string;
  name: string;
  address: string;
  latitude?: number | null;
  longitude?: number | null;
  parkId?: string;
  parkName?: string;
  isOnline: boolean;
  tariffPerKwh?: number | null;
  tariff?: unknown;
  connectors: readonly ({ connectorId: number } & Record<string, unknown>)[];
}

/**
 * The response of `GET /partner/connectors/:code`: everything a partner needs
 * to show the gun and start a session on it. Returns null when the station view
 * has no such connector (e.g. a gun removed from a charger.mn location), which
 * the route reports as not found rather than inventing a gun.
 *
 * `cpId` and `connectorId` are exactly the values `POST /sessions/start` takes —
 * for stations served through charger.mn that is still Eplug's `cpId`, not the
 * OCPI location id, because the start route does the OCPI hand-off itself.
 */
export function toConnectorLookup(view: StationViewLike, connectorId: number, code: string) {
  const connector = view.connectors.find((c) => c.connectorId === connectorId);
  if (!connector) return null;
  return {
    code,
    cpId: view.cpId,
    connectorId,
    station: {
      id: view.id,
      cpId: view.cpId,
      name: view.name,
      address: view.address,
      latitude: view.latitude ?? null,
      longitude: view.longitude ?? null,
      parkId: view.parkId,
      parkName: view.parkName,
      isOnline: view.isOnline,
    },
    connector: { ...connector, code },
    tariffPerKwh: view.tariffPerKwh ?? null,
    tariff: view.tariff ?? null,
  };
}
