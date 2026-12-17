import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  OcpiCdr,
  OcpiSession,
  type OcpiConnectionDoc,
} from '../../models';
import {
  CHARGER_MN_CODE,
  handleCommandResult,
  handleIncomingCredentialsPost,
  handleLocationPatch,
  handleSessionPatch,
  ocpiEmspEndpoints,
  ocpiPublic221Url,
  ocpiTimestamp,
  upsertOcpiCdr,
  upsertOcpiSession,
  verifyIncomingOcpiToken,
} from '../../services/ocpi.service';
import {
  getCpoConnector,
  getCpoEvse,
  getCpoLocation,
  getCpoToken,
  handleCpoCredentialsDelete,
  handleCpoCredentialsGet,
  handleCpoCredentialsPost,
  handleCpoCredentialsPut,
  handleCpoStartSession,
  handleCpoStopSession,
  listCpoCdrs,
  listCpoLocations,
  listCpoSessions,
  listCpoTariffs,
  ocpiCpoEndpoints,
  upsertCpoToken,
  verifyIncomingOcpiCpoToken,
} from '../../services/ocpiCpo.service';
import { asyncHandler } from '../middleware';
import { notifyPartnerStartFailed } from '../../driver/partner';

declare module 'express-serve-static-core' {
  interface Request {
    ocpiConnection?: OcpiConnectionDoc;
  }
}

function echoCorrelationHeaders(req: Request, res: Response): void {
  const reqId = req.header('x-request-id');
  const corrId = req.header('x-correlation-id');
  if (reqId) res.setHeader('X-Request-ID', reqId);
  if (corrId) res.setHeader('X-Correlation-ID', corrId);
}

function ocpiSuccess(req: Request, res: Response, data?: unknown, status = 200): void {
  echoCorrelationHeaders(req, res);
  res.status(status).json({
    ...(data !== undefined ? { data } : {}),
    status_code: 1000,
    timestamp: ocpiTimestamp(),
  });
}

function ocpiError(req: Request, res: Response, httpStatus: number, statusCode: number, message: string): void {
  echoCorrelationHeaders(req, res);
  res.status(httpStatus).json({
    status_code: statusCode,
    status_message: message,
    timestamp: ocpiTimestamp(),
  });
}

function requireOcpiAuth(allowTokenA = false) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const cpoConn = await verifyIncomingOcpiCpoToken(req.header('authorization'), allowTokenA);
      if (cpoConn) {
        req.ocpiConnection = cpoConn;
        next();
        return;
      }
      req.ocpiConnection = await verifyIncomingOcpiToken(req.header('authorization'), allowTokenA);
      next();
    } catch (err) {
      ocpiError(req, res, 401, 2000, err instanceof Error ? err.message : 'Unauthorized');
    }
  };
}

function requireOcpiCpoAuth() {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const conn = await verifyIncomingOcpiCpoToken(req.header('authorization'), false);
    if (!conn) {
      ocpiError(req, res, 401, 2000, 'Unauthorized');
      return;
    }
    req.ocpiConnection = conn;
    next();
  };
}

function parseOcpiPagination(req: Request) {
  const offset = Math.max(0, Number.parseInt(String(req.query.offset ?? '0'), 10) || 0);
  const rawLimit = Number.parseInt(String(req.query.limit ?? '100'), 10) || 100;
  const limit = Math.min(100, Math.max(1, rawLimit));
  const dateFrom = req.query.date_from ? new Date(String(req.query.date_from)) : undefined;
  const dateTo = req.query.date_to ? new Date(String(req.query.date_to)) : undefined;
  return {
    offset,
    limit,
    dateFrom: dateFrom && !Number.isNaN(dateFrom.getTime()) ? dateFrom : undefined,
    dateTo: dateTo && !Number.isNaN(dateTo.getTime()) ? dateTo : undefined,
  };
}

function sendOcpiPaginated(
  req: Request,
  res: Response,
  data: unknown[],
  total: number,
  offset: number,
  limit: number,
) {
  res.setHeader('X-Total-Count', String(total));
  res.setHeader('X-Limit', String(limit));
  if (offset + data.length < total) {
    const base = `${ocpiPublic221Url()}${req.path.replace(/^\/2\.2\.1/, '')}`;
    const nextParams = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) {
      if (v !== undefined && k !== 'offset' && k !== 'limit') nextParams.set(k, String(v));
    }
    nextParams.set('offset', String(offset + data.length));
    nextParams.set('limit', String(limit));
    res.setHeader('Link', `<${base}?${nextParams.toString()}>; rel="next"`);
  }
  ocpiSuccess(req, res, data);
}

export const ocpiRouter = Router();

// Versions & 2.2.1 endpoint discovery (accepts Token A during handshake and Token B afterwards)
ocpiRouter.get('/versions', requireOcpiAuth(true), (req, res) => {
  ocpiSuccess(req, res, [{ version: '2.2.1', url: ocpiPublic221Url() }]);
});

ocpiRouter.get('/2.2.1', requireOcpiAuth(true), (req, res) => {
  const isCpo = req.ocpiConnection?.role === 'CPO';
  ocpiSuccess(req, res, {
    version: '2.2.1',
    endpoints: isCpo ? ocpiCpoEndpoints() : ocpiEmspEndpoints(),
  });
});

// Credentials handshake (CPO or reverse eMSP)
ocpiRouter.post(
  '/2.2.1/credentials',
  requireOcpiAuth(true),
  asyncHandler(async (req, res) => {
    try {
      const data =
        req.ocpiConnection?.role === 'CPO'
          ? await handleCpoCredentialsPost(req.ocpiConnection, req.body ?? {})
          : await handleIncomingCredentialsPost(req.ocpiConnection!, req.body);
      ocpiSuccess(req, res, data);
    } catch (err: any) {
      ocpiError(req, res, 400, err?.ocpiStatusCode ?? 2001, err?.message ?? 'Credentials error');
    }
  }),
);

ocpiRouter.put(
  '/2.2.1/credentials',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const data = await handleCpoCredentialsPut(req.ocpiConnection!, req.body ?? {});
      ocpiSuccess(req, res, data);
    } catch (err: any) {
      ocpiError(req, res, 400, err?.ocpiStatusCode ?? 2001, err?.message ?? 'Credentials error');
    }
  }),
);

ocpiRouter.get(
  '/2.2.1/credentials',
  requireOcpiCpoAuth(),
  (req, res) => {
    ocpiSuccess(req, res, handleCpoCredentialsGet(req.ocpiConnection!));
  },
);

ocpiRouter.delete(
  '/2.2.1/credentials',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    await handleCpoCredentialsDelete(req.ocpiConnection!);
    ocpiSuccess(req, res);
  }),
);

// Locations RECEIVER: EVSE status PATCH
ocpiRouter.patch(
  '/2.2.1/emsp/locations/:countryCode/:partyId/:locationId/:evseUid',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    try {
      await handleLocationPatch(
        req.ocpiConnection?.code ?? CHARGER_MN_CODE,
        String(req.params.locationId),
        String(req.params.evseUid),
        req.body ?? {},
      );
      ocpiSuccess(req, res);
    } catch (err) {
      ocpiError(req, res, 404, 2003, err instanceof Error ? err.message : 'Location or EVSE not found');
    }
  }),
);

// Sessions RECEIVER: PUT (start/end) & PATCH (1-minute updates)
ocpiRouter.put(
  '/2.2.1/emsp/sessions/:countryCode/:partyId/:sessionId',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    await upsertOcpiSession(
      req.ocpiConnection?.code ?? CHARGER_MN_CODE,
      { ...(req.body ?? {}), id: req.params.sessionId },
      String(req.params.countryCode),
      String(req.params.partyId),
    );
    ocpiSuccess(req, res);
  }),
);

ocpiRouter.patch(
  '/2.2.1/emsp/sessions/:countryCode/:partyId/:sessionId',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    await handleSessionPatch(
      req.ocpiConnection?.code ?? CHARGER_MN_CODE,
      String(req.params.sessionId),
      req.body ?? {},
    );
    ocpiSuccess(req, res);
  }),
);

ocpiRouter.get(
  '/2.2.1/emsp/sessions/:countryCode/:partyId/:sessionId',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    const doc = await OcpiSession.findOne({
      connectionCode: req.ocpiConnection?.code ?? CHARGER_MN_CODE,
      sessionId: req.params.sessionId,
    }).lean();
    if (!doc) {
      ocpiError(req, res, 404, 2003, 'Session not found');
      return;
    }
    ocpiSuccess(req, res, doc.raw ?? doc);
  }),
);

// CDRs RECEIVER: POST (idempotent) & GET
ocpiRouter.post(
  '/2.2.1/emsp/cdrs',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    const cdr = (req.body ?? {}) as Record<string, unknown>;
    const connCode = req.ocpiConnection?.code ?? CHARGER_MN_CODE;
    await upsertOcpiCdr(
      connCode,
      cdr,
      req.ocpiConnection?.cpoCountryCode ?? 'MN',
      req.ocpiConnection?.cpoPartyId ?? 'CHR',
    );
    if (cdr.id) {
      res.setHeader('Location', `${ocpiPublic221Url()}/emsp/cdrs/${encodeURIComponent(String(cdr.id))}`);
    }
    ocpiSuccess(req, res);
  }),
);

ocpiRouter.get(
  '/2.2.1/emsp/cdrs/:cdrId',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    const doc = await OcpiCdr.findOne({
      connectionCode: req.ocpiConnection?.code ?? CHARGER_MN_CODE,
      cdrId: req.params.cdrId,
    }).lean();
    if (!doc) {
      ocpiError(req, res, 404, 2003, 'CDR not found');
      return;
    }
    ocpiSuccess(req, res, doc.raw ?? doc);
  }),
);

// Commands SENDER callback: response_url POST
ocpiRouter.post(
  '/2.2.1/emsp/commands/:commandType/:commandId',
  requireOcpiAuth(false),
  asyncHandler(async (req, res) => {
    const cmd = await handleCommandResult(String(req.params.commandId), req.body ?? {});
    await notifyPartnerStartFailed(cmd);
    ocpiSuccess(req, res);
  }),
);

// ---------------------------------------------------------------------------
// OCPI 2.2.1 CPO endpoints (Eplug exposing stations to external eMSP partners)
// ---------------------------------------------------------------------------

ocpiRouter.get(
  '/2.2.1/cpo/locations',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const pg = parseOcpiPagination(req);
    const { data, total } = await listCpoLocations(req.ocpiConnection!, pg);
    sendOcpiPaginated(req, res, data, total, pg.offset, pg.limit);
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/locations/:locationId',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const data = await getCpoLocation(req.ocpiConnection!, String(req.params.locationId));
      ocpiSuccess(req, res, data);
    } catch (err) {
      ocpiError(req, res, 404, 2003, err instanceof Error ? err.message : 'Location not found');
    }
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/locations/:locationId/:evseUid',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const data = await getCpoEvse(
        req.ocpiConnection!,
        String(req.params.locationId),
        String(req.params.evseUid),
      );
      ocpiSuccess(req, res, data);
    } catch (err) {
      ocpiError(req, res, 404, 2003, err instanceof Error ? err.message : 'EVSE not found');
    }
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/locations/:locationId/:evseUid/:connectorId',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const data = await getCpoConnector(
        req.ocpiConnection!,
        String(req.params.locationId),
        String(req.params.evseUid),
        String(req.params.connectorId),
      );
      ocpiSuccess(req, res, data);
    } catch (err) {
      ocpiError(req, res, 404, 2003, err instanceof Error ? err.message : 'Connector not found');
    }
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/tariffs',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const pg = parseOcpiPagination(req);
    const { data, total } = await listCpoTariffs(req.ocpiConnection!, pg);
    sendOcpiPaginated(req, res, data, total, pg.offset, pg.limit);
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/sessions',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const pg = parseOcpiPagination(req);
    const { data, total } = await listCpoSessions(req.ocpiConnection!, pg);
    sendOcpiPaginated(req, res, data, total, pg.offset, pg.limit);
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/cdrs',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const pg = parseOcpiPagination(req);
    const { data, total } = await listCpoCdrs(req.ocpiConnection!, pg);
    sendOcpiPaginated(req, res, data, total, pg.offset, pg.limit);
  }),
);

ocpiRouter.put(
  '/2.2.1/cpo/tokens/:countryCode/:partyId/:uid',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const type = String(req.query.type ?? req.body?.type ?? 'RFID');
      await upsertCpoToken(
        req.ocpiConnection!,
        String(req.params.countryCode),
        String(req.params.partyId),
        String(req.params.uid),
        type,
        req.body ?? {},
        false,
      );
      ocpiSuccess(req, res);
    } catch (err: any) {
      ocpiError(req, res, err?.statusCode ?? 403, 2000, err?.message ?? 'Forbidden');
    }
  }),
);

ocpiRouter.patch(
  '/2.2.1/cpo/tokens/:countryCode/:partyId/:uid',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const type = String(req.query.type ?? req.body?.type ?? 'RFID');
      await upsertCpoToken(
        req.ocpiConnection!,
        String(req.params.countryCode),
        String(req.params.partyId),
        String(req.params.uid),
        type,
        req.body ?? {},
        true,
      );
      ocpiSuccess(req, res);
    } catch (err: any) {
      const status = err?.statusCode ?? 404;
      ocpiError(req, res, status, status === 404 ? 2004 : 2000, err?.message ?? 'Token error');
    }
  }),
);

ocpiRouter.get(
  '/2.2.1/cpo/tokens/:countryCode/:partyId/:uid',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    try {
      const type = String(req.query.type ?? 'RFID');
      const data = await getCpoToken(
        req.ocpiConnection!,
        String(req.params.countryCode),
        String(req.params.partyId),
        String(req.params.uid),
        type,
      );
      ocpiSuccess(req, res, data);
    } catch (err: any) {
      const status = err?.statusCode ?? 404;
      ocpiError(req, res, status, status === 404 ? 2004 : 2000, err?.message ?? 'Token not found');
    }
  }),
);

ocpiRouter.post(
  '/2.2.1/cpo/commands/START_SESSION',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const data = await handleCpoStartSession(req.ocpiConnection!, req.body ?? {});
    ocpiSuccess(req, res, data);
  }),
);

ocpiRouter.post(
  '/2.2.1/cpo/commands/STOP_SESSION',
  requireOcpiCpoAuth(),
  asyncHandler(async (req, res) => {
    const data = await handleCpoStopSession(req.ocpiConnection!, req.body ?? {});
    ocpiSuccess(req, res, data);
  }),
);

// Fallback for any unknown OCPI path so OCPI JSON envelope is returned
ocpiRouter.use((req, res) => {
  ocpiError(req, res, 404, 2001, `Unknown OCPI endpoint: ${req.method} ${req.originalUrl}`);
});
