const crypto = require('crypto');

const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const HASH_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

/** A PIN is a string of at least 4 characters after trimming. */
function isValidPin(pin) {
    return typeof pin === 'string' && pin.trim().length >= 4;
}

/** True if a stored value is in our 'salt:scrypt' form (as opposed to legacy plain text). */
function isHashedPin(stored) {
    return typeof stored === 'string' && HASH_RE.test(stored);
}

/** Returns 'salt:hash' (hex) using scrypt. */
function hashPin(pin) {
    if (!isValidPin(pin)) {
        throw new Error('PIN must be a string of at least 4 digits/characters');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    return `${salt}:${crypto.scryptSync(pin.trim(), salt, 64).toString('hex')}`;
}

/** Constant-time check of a candidate PIN against a stored 'salt:hash'. */
function verifyPin(pin, stored) {
    if (typeof pin !== 'string' || !isHashedPin(stored)) return false;
    const [salt, hash] = stored.split(':');
    const candidate = crypto.scryptSync(pin.trim(), salt, 64);
    return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

/**
 * The one PIN gate for every route. `account` is a Nurse or Patient document.
 * Returns null when the PIN is right, else { status, message } for the response.
 */
async function checkPin(account, pin) {
    if (!pin) return { status: 401, message: 'PIN is required' };
    if (!account.pin) {
        return { status: 403, message: 'No PIN set for this account. Ask an administrator to reset it.' };
    }

    const Model = account.constructor;
    const now = new Date();
    // Count the attempt before checking it, so parallel guesses can't all slip under the limit.
    const acct = await Model.findOneAndUpdate(
        { _id: account._id, $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] },
        { $inc: { failedPins: 1 } },
        { new: true }
    );
    const locked = { status: 429, message: 'Too many wrong PINs. Try again in 15 minutes.' };
    if (!acct) return locked;

    const tooMany = acct.failedPins > MAX_FAILS;
    if (!tooMany && verifyPin(pin, acct.pin)) {
        await Model.updateOne({ _id: acct._id }, { failedPins: 0, lockedUntil: null });
        return null;
    }
    if (acct.failedPins >= MAX_FAILS) {
        await Model.updateOne({ _id: acct._id }, { failedPins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) });
    }
    return tooMany ? locked : { status: 401, message: 'Invalid PIN' };
}

module.exports = { isValidPin, isHashedPin, hashPin, verifyPin, checkPin, MAX_FAILS };
