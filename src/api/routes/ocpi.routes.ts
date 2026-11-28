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
      req.ocpiConnection = await verifyIncomingOcpiToken(req.header('authorization'), allowTokenA);
      next();
    } catch (err) {
      ocpiError(req, res, 401, 2000, err instanceof Error ? err.message : 'Unauthorized');
    }
  };
}

export const ocpiRouter = Router();

// Versions & 2.2.1 endpoint discovery (accepts Token A during handshake and Token B afterwards)
ocpiRouter.get('/versions', requireOcpiAuth(true), (req, res) => {
  ocpiSuccess(req, res, [{ version: '2.2.1', url: ocpiPublic221Url() }]);
});

ocpiRouter.get('/2.2.1', requireOcpiAuth(true), (req, res) => {
  ocpiSuccess(req, res, {
    version: '2.2.1',
    endpoints: ocpiEmspEndpoints(),
  });
});

// Reverse credentials handshake (if CPO initiates with our Token A)
ocpiRouter.post(
  '/2.2.1/credentials',
  requireOcpiAuth(true),
  asyncHandler(async (req, res) => {
    const data = await handleIncomingCredentialsPost(req.ocpiConnection!, req.body);
    ocpiSuccess(req, res, data);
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

// Fallback for any unknown OCPI path so OCPI JSON envelope is returned
ocpiRouter.use((req, res) => {
  ocpiError(req, res, 404, 2001, `Unknown OCPI endpoint: ${req.method} ${req.originalUrl}`);
});
