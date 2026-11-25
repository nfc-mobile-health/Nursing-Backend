const express = require('express');
const router = express.Router();
const Credential = require('../models/Credential');
const { getCaCertPem } = require('../services/credentialService');
const { forceIssue } = require('../services/credentialStore');
const Nurse = require('../models/Nurse');
const Patient = require('../models/Patient');
const { checkPin } = require('../services/pinAuth');

// Find the registered account behind ownerId and check its PIN (x-pin header).
// The stored credential's role wins over the body's, so one role can't act on the other's key.
// Returns the role, or null after sending the error response.
async function authOwner(req, res) {
    const fail = (status, message) => { res.status(status).json({ success: false, message }); return null; };
    const { ownerId } = req.body;
    if (!ownerId) return fail(400, 'ownerId is required');

    const role = (await Credential.findOne({ ownerId }))?.role || req.body.role;
    const Model = role === 'nurse' ? Nurse : role === 'patient' ? Patient : null;
    if (!Model) return fail(400, "role ('nurse'|'patient') is required");

    const owner = await Model.findOne({ [`${role}Id`]: ownerId });
    if (!owner) return fail(404, 'Account not found');

    const err = await checkPin(owner, req.headers['x-pin']);
    return err ? fail(err.status, err.message) : role;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Public CA certificate — devices use this to verify peers.
// Defined before /:ownerId so "ca" isn't swallowed as an ownerId.
router.get('/ca', (req, res) => {
    try {
        res.json({ success: true, caCertificate: getCaCertPem() });
    } catch (err) {
        console.error('[CREDENTIALS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Verify a credential's usability (expiry + revocation).
router.get('/verify/:ownerId', async (req, res) => {
    try {
        const cred = await Credential.findOne({ ownerId: req.params.ownerId });
        if (!cred) return res.status(404).json({ success: false, valid: false, reason: 'Not registered' });
        if (cred.isRevoked) return res.json({ success: true, valid: false, reason: 'Revoked' });
        if (cred.expiresAt <= new Date()) return res.json({ success: true, valid: false, reason: 'Expired' });
        res.json({ success: true, valid: true, role: cred.role });
    } catch (err) {
        console.error('[CREDENTIALS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Public material for one owner (NEVER the private key).
router.get('/:ownerId', async (req, res) => {
    try {
        const cred = await Credential.findOne({ ownerId: req.params.ownerId });
        if (!cred) return res.status(404).json({ success: false, message: 'No credential found' });
        res.json({
            success: true,
            credential: {
                ownerId: cred.ownerId,
                role: cred.role,
                publicKey: cred.pubKeyB64,
                certificate: cred.certPem,
                caCertificate: getCaCertPem(),
                serialNumber: cred.serialNumber,
                issuedAt: cred.issuedAt,
                expiresAt: cred.expiresAt,
                isRevoked: cred.isRevoked
            }
        });
    } catch (err) {
        console.error('[CREDENTIALS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Revoke a credential (lost-device flow). Needs the owner's PIN.
router.post('/revoke', async (req, res) => {
    try {
        const { ownerId, reason } = req.body;
        if (!(await authOwner(req, res))) return;

        const cred = await Credential.findOneAndUpdate(
            { ownerId },
            { isRevoked: true, revokedAt: new Date() },
            { new: true }
        );
        if (!cred) return res.status(404).json({ success: false, message: 'Credential not found' });

        console.log(`[CREDENTIALS] Revoked: ${ownerId} (${reason || 'no reason'})`);
        res.json({ success: true, message: `Credential revoked for ${ownerId}` });
    } catch (err) {
        console.error('[CREDENTIALS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Rotate — force a fresh keypair + cert. Needs the owner's PIN.
// Used when a key may be compromised (re-register returns the existing key).
router.post('/rotate', async (req, res) => {
    try {
        const { ownerId } = req.body;
        const role = await authOwner(req, res);
        if (!role) return;

        const credentials = await forceIssue(ownerId, role);
        console.log(`[CREDENTIALS] Rotated: ${ownerId} (${role})`);
        res.json({ success: true, message: 'Credential rotated', credentials });
    } catch (err) {
        console.error('[CREDENTIALS] Rotate error:', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
