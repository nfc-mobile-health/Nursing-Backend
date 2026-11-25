const express = require('express');
const router = express.Router();
const Nurse = require('../models/Nurse');
const { issueOrReuse, getUsableCredentials } = require('../services/credentialStore');
const { hashPin, isValidPin, checkPin } = require('../services/pinAuth');

// Register a nurse and issue their credential.
// Idempotent: re-registering an existing nurse needs their PIN and returns the
// stored credential (incl. private key), so a wiped device can re-provision.
router.post('/register', async (req, res) => {
    try {
        const { nurseId, name, age, gender, pointOfCare, contactNo, pin } = req.body;

        if (!nurseId || !name || !pointOfCare) {
            return res.status(400).json({ success: false, message: 'nurseId, name, and pointOfCare are required' });
        }
        if (!isValidPin(pin)) {
            return res.status(400).json({ success: false, message: 'PIN of at least 4 digits is required' });
        }

        let nurse = await Nurse.findOne({ nurseId });
        let created = false;
        if (!nurse) {
            try {
                nurse = await Nurse.create({ nurseId, name, age, gender, pointOfCare, contactNo, pin: hashPin(pin) });
                created = true;
            } catch (e) {
                // A parallel retry created it first: handle this request as a re-register.
                if (e.code !== 11000) throw e;
                nurse = await Nurse.findOne({ nurseId });
            }
        }
        if (!created) {
            const err = await checkPin(nurse, pin);
            if (err) return res.status(err.status).json({ success: false, message: err.message });
        }

        // Issue (or reuse) the credential. Best-effort: a CA hiccup must not block
        // user registration — the device can retry / call /rotate later.
        let credentials = null, credentialError = null;
        try {
            ({ credentials } = await issueOrReuse(nurseId, 'nurse'));
        } catch (e) {
            credentialError = e.message;
            console.error('[NURSES] Credential issuance failed:', e.message);
        }

        res.status(created ? 201 : 200).json({
            success: true,
            message: created ? 'Nurse registered' : 'Nurse already registered',
            nurse,
            credentials,
            ...(credentialError ? { credentialError } : {})
        });

    } catch (err) {
        console.error('[NURSES] Register error:', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Nurse login with PIN authentication.
router.post('/login', async (req, res) => {
    try {
        const { nurseId, pin } = req.body;

        if (!nurseId) {
            return res.status(400).json({ success: false, message: 'nurseId is required' });
        }

        const nurse = await Nurse.findOne({ nurseId });
        if (!nurse) {
            return res.status(404).json({ success: false, message: 'Nurse not found. Please register first.' });
        }

        const err = await checkPin(nurse, pin);
        if (err) return res.status(err.status).json({ success: false, message: err.message });

        // Credentials returned for authorized nurse session
        let credentials = null;
        try {
            credentials = await getUsableCredentials(nurseId, 'nurse');
        } catch (e) {
            console.error('[NURSES] Credential fetch failed:', e.message);
        }

        res.json({
            success: true,
            message: 'Login successful',
            nurse,
            credentials
        });
    } catch (err) {
        console.error('[NURSES] Login error:', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get nurse profile and credentials. PIN goes in the x-pin header (never the URL, which gets logged).
router.get('/:nurseId', async (req, res) => {
    try {
        const nurse = await Nurse.findOne({ nurseId: req.params.nurseId });
        if (!nurse) return res.status(404).json({ success: false, message: 'Nurse not found' });

        const err = await checkPin(nurse, req.headers['x-pin']);
        if (err) return res.status(err.status).json({ success: false, message: err.message });

        // Best-effort: a credential lookup hiccup must not block login.
        let credentials = null;
        try {
            credentials = await getUsableCredentials(req.params.nurseId, 'nurse');
        } catch (e) {
            console.error('[NURSES] Credential fetch failed:', e.message);
        }

        res.json({ success: true, nurse, credentials });
    } catch (err) {
        console.error('[NURSES]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
