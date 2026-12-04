import { Router } from 'express';
import { z } from 'zod';
import { clearedPinLock, hashPin, verifyPin } from '../auth/pin';
import { requireUser, setSessionCookie, toPublicUser } from '../auth/session';
import { isInternalDriver } from '../../services/wallet.service';
import { CURRENT_TERMS_VERSION } from '../terms';
import { badRequest, conflict, guard, HOUR, notFound, parseBody, route } from '../http';
import { DRIVER_GUIDES, FAVORITES_MAX, store, type DriverGuide, type StoredUser } from '../store';
import { getStation } from '../charging';
import { changePinSchema, normalizePhone, updateProfileSchema } from '../validation';
import { verifyEbarimtCustomerNo, verifyTaxpayer } from '../../services/ebarimt.service';
import { itcEasyRegisterService } from '../../services/itc-easy-register.service';

export const accountRoutes = Router();

const ACCOUNT_NOT_FOUND = 'Таны бүртгэлийг олсонгүй';

/** Deactivates the account and releases its charge tag. */
accountRoutes.delete(
  '/',
  route(async (req) => {
    const user = await requireUser(req, { allowUnacceptedTerms: true });
    const updated = await store.updateUser(user.id, {
      isActive: false,
      idTag: undefined,
      name: 'Deleted User',
    });
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);
    return { ok: true, message: 'Бүртгэл амжилттай устгагдлаа' };
  }),
);

const acceptTermsSchema = z.object({
  accepted: z.literal(true, { message: 'Үргэлжлүүлэхийн тулд нөхцөлийг зөвшөөрнө үү' }),
});

/** Records explicit acceptance of the current Terms of Service version. */
accountRoutes.post(
  '/terms/accept',
  route(async (req) => {
    const user = await requireUser(req, { allowUnacceptedTerms: true });
    parseBody(req, acceptTermsSchema);

    const acceptedAt = new Date().toISOString();
    const updated = await store.updateUser(user.id, {
      termsAcceptedVersion: CURRENT_TERMS_VERSION,
      termsAcceptedAt: acceptedAt,
    });
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);

    const isInternal = await isInternalDriver(updated.id);
    return {
      ok: true,
      user: toPublicUser(updated, isInternal),
      confirmation: {
        version: CURRENT_TERMS_VERSION,
        acceptedAt,
      },
    };
  }),
);

/**
 * The driver finished (or skipped) the first-run guide on one surface. Idempotent:
 * marking a guide that is already done just returns the account.
 */
accountRoutes.post(
  '/guides/:surface/done',
  route(async (req) => {
    const user = await requireUser(req);
    const surface = req.params.surface as DriverGuide;
    if (!DRIVER_GUIDES.includes(surface)) {
      throw badRequest('Тодорхойгүй заавар', { surface: 'app эсвэл web байх ёстой' });
    }
    const pending = (user.pendingGuides ?? []).filter((g) => g !== surface);
    if (pending.length === (user.pendingGuides ?? []).length) {
      return { ok: true, user: toPublicUser(user) };
    }
    const updated = await store.updateUser(user.id, {
      pendingGuides: pending.length ? pending : undefined,
    });
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);
    return { ok: true, user: toPublicUser(updated) };
  }),
);

accountRoutes.patch(
  '/profile',
  route(async (req) => {
    const user = await requireUser(req);
    const body = parseBody(req, updateProfileSchema);

    const patch: Partial<StoredUser> = {};
    if (body.name !== undefined) patch.name = body.name || undefined;
    if (body.locale !== undefined) patch.locale = body.locale;
    if (body.vehicleBrand !== undefined) patch.vehicleBrand = body.vehicleBrand || undefined;
    if (body.vehicleModel !== undefined) patch.vehicleModel = body.vehicleModel || undefined;

    let ebarimtVerification: any = undefined;
    if (body.ebarimtCustomerNo !== undefined) {
      const cleanEbarimt = body.ebarimtCustomerNo.trim();
      if (cleanEbarimt) {
        ebarimtVerification = await verifyEbarimtCustomerNo(cleanEbarimt, user.phone);
        if (!ebarimtVerification.valid) {
          throw badRequest(ebarimtVerification.message, {
            ebarimtCustomerNo: ebarimtVerification.message,
          });
        }
        patch.ebarimtCustomerNo = cleanEbarimt;
      } else {
        patch.ebarimtCustomerNo = undefined;
      }
    }

    if (body.email !== undefined && (body.email || undefined) !== user.email) {
      if (body.email) {
        const existing = await store.findUserByEmail(body.email);
        if (existing && existing.id !== user.id) {
          throw conflict('Энэ и-мэйл хаяг аль хэдийн ашиглагдаж байна', {
            email: 'Энэ и-мэйл хаяг өөр бүртгэлд холбогдсон байна',
          });
        }
      }
      // Email is optional, so clearing the field removes it from the account.
      patch.email = body.email || undefined;
      patch.emailVerifiedAt = undefined;
    }

    // The phone number is how the driver signs in, so it only ever changes
    // through the SMS code flow — never by typing it here.
    if (body.phone !== undefined) {
      const phone = body.phone ? normalizePhone(body.phone) : null;
      if (phone !== (user.phone ?? null)) {
        throw badRequest('Утасны дугаараа «Аюулгүй байдал» хэсэгт SMS кодоор баталгаажуулж солино уу', {
          phone: 'Утасны дугаарыг SMS кодоор баталгаажуулж солино',
        });
      }
    }

    if (Object.keys(patch).length === 0) {
      return { user: toPublicUser(user), ebarimtVerification };
    }

    const updated = await store.updateUser(user.id, patch);
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);
    return { user: toPublicUser(updated), ebarimtVerification };
  }),
);

/**
 * Pre-validation for E-Barimt customer code / TIN before saving.
 */
accountRoutes.get(
  '/ebarimt/check-org/:code',
  route(async (req) => {
    const code = req.params.code?.trim();
    if (!code) throw badRequest('Байгууллагын регистрийн дугаараа оруулна уу');
    const result = await verifyTaxpayer(code);
    return { ok: true, result };
  }),
);

accountRoutes.post(
  '/ebarimt/verify',
  route(async (req) => {
    const user = await requireUser(req);
    const body = parseBody(
      req,
      z.object({
        code: z.string().trim(),
      }),
    );
    const result = await verifyEbarimtCustomerNo(body.code, user.phone);
    return { ok: true, result };
  }),
);

/**
 * Хялбар бүртгэл: finds the driver's e-Barimt customer code from the phone
 * number they sign in with (already proven by SMS), so they need not look it
 * up in the e-Barimt app. Nothing is saved here: the app shows the code and
 * the driver saves it through PATCH /profile, which verifies it again.
 */
accountRoutes.get(
  '/ebarimt/lookup',
  route(async (req) => {
    const user = await requireUser(req);
    guard(req, `ebarimt-lookup:${user.id}`, 20, HOUR);
    // Stored as +976XXXXXXXX; e-Barimt knows the 8-digit local number.
    const local = (user.phone ?? '').replace(/\D/g, '').replace(/^976(?=\d{8}$)/, '');
    if (!/^\d{8}$/.test(local)) {
      throw badRequest('Таны бүртгэлд Монгол утасны дугаар алга байна');
    }
    const profile = await itcEasyRegisterService.getProfile({ phoneNum: local });
    const code = profile.loginName?.trim();
    if (!profile.valid || !code) {
      return {
        ok: true,
        found: false,
        message: 'Энэ утасны дугаараар И-Баримтад бүртгэл олдсонгүй. Кодоо гараар оруулна уу.',
      };
    }
    // ITC's documented example answers with a masked code ("11***475"). Then
    // the account exists but the driver must type the full code themselves.
    if (!/^\d{8,9}$/.test(code)) {
      return { ok: true, found: true, masked: code };
    }
    return { ok: true, found: true, customerNo: code };
  }),
);

// ---------------------------------------------------------------------------
// Favourite stations
// ---------------------------------------------------------------------------

const stationIdParam = z.string().regex(/^[a-f\d]{24}$/i, 'Буруу станцын дугаар');

accountRoutes.get(
  '/favorites',
  route(async (req) => {
    const user = await requireUser(req);
    return { stationIds: await store.listFavorites(user.id) };
  }),
);

accountRoutes.put(
  '/favorites/:stationId',
  route(async (req) => {
    const user = await requireUser(req);
    guard(req, `favorites:${user.id}`, 120, HOUR);
    const parsed = stationIdParam.safeParse(req.params.stationId);
    if (!parsed.success) throw badRequest('Буруу станцын дугаар');
    const station = await getStation(parsed.data);
    if (!station) throw notFound('Тухайн цэнэглэх станцыг олсонгүй');
    const result = await store.addFavorite(user.id, station.id);
    if (result === 'full') {
      throw conflict(`Хамгийн ихдээ ${FAVORITES_MAX} станц хадгалах боломжтой`);
    }
    return { stationIds: result };
  }),
);

accountRoutes.delete(
  '/favorites/:stationId',
  route(async (req) => {
    const user = await requireUser(req);
    guard(req, `favorites:${user.id}`, 120, HOUR);
    const parsed = stationIdParam.safeParse(req.params.stationId);
    if (!parsed.success) throw badRequest('Буруу станцын дугаар');
    return { stationIds: await store.removeFavorite(user.id, parsed.data) };
  }),
);

/**
 * Signs the account out everywhere except this device: bumping tokenVersion
 * invalidates every session cookie, then this device gets a fresh one.
 */
accountRoutes.post(
  '/sign-out-others',
  route(async (req, res) => {
    const user = await requireUser(req);
    guard(req, `sign-out-others:${user.id}`, 10, HOUR);
    const updated = await store.updateUser(user.id, {
      tokenVersion: (user.tokenVersion ?? 0) + 1,
    });
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);
    setSessionCookie(res, updated);
    return { ok: true };
  }),
);

/** Changes the sign-in PIN, or sets the first one on an account that has none. */
accountRoutes.post(
  '/pin',
  route(async (req, res) => {
    const user = await requireUser(req);
    guard(req, `account-pin:${user.id}`, 10, HOUR);
    const body = parseBody(req, changePinSchema);

    if (user.pinHash) {
      const matches = body.currentPin ? await verifyPin(body.currentPin, user.pinHash) : false;
      if (!matches) {
        throw badRequest('Тэмдэглэсэн талбаруудаа шалгана уу', {
          currentPin: 'Одоогийн PIN код буруу байна',
        });
      }
    }

    const updated = await store.updateUser(user.id, {
      pinHash: await hashPin(body.pin),
      ...clearedPinLock,
      tokenVersion: (user.tokenVersion ?? 0) + 1,
    });
    if (!updated) throw notFound(ACCOUNT_NOT_FOUND);

    // Bumping tokenVersion invalidates every existing cookie; re-issuing one
    // keeps this device signed in while other devices are signed out.
    setSessionCookie(res, updated);
    return { ok: true, user: toPublicUser(updated) };
  }),
);
