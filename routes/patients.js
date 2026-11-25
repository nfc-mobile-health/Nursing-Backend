const express = require('express');
const router = express.Router();
const Patient = require('../models/Patient');
const { issueOrReuse, getUsableCredentials } = require('../services/credentialStore');
const { hashPin, isValidPin, checkPin } = require('../services/pinAuth');

// Register a patient and issue their credential.
// Idempotent: re-registering an existing patient needs their PIN and returns the
// stored credential (incl. private key), so a wiped device can re-provision.
router.post('/register', async (req, res) => {
    try {
        const { patientId, name, age, gender, bloodType, sugar, height, weight, oxygenLevel, spo2, contactNo, pin } = req.body;
        const resolvedOxygen = oxygenLevel || spo2;

        if (!patientId || !name) {
            return res.status(400).json({ success: false, message: 'patientId and name are required' });
        }
        if (!isValidPin(pin)) {
            return res.status(400).json({ success: false, message: 'PIN of at least 4 digits is required' });
        }

        let patient = await Patient.findOne({ patientId });
        const created = !patient;
        if (patient) {
            const err = await checkPin(patient, pin);
            if (err) return res.status(err.status).json({ success: false, message: err.message });
        } else {
            patient = await Patient.create({
                patientId,
                name,
                age,
                gender,
                bloodType,
                sugar,
                height,
                weight,
                oxygenLevel: resolvedOxygen,
                contactNo,
                pin: hashPin(pin)
            });
        }

        // Issue (or reuse) the credential. Best-effort: a CA hiccup must not block
        // user registration — the device can retry / call /rotate later.
        let credentials = null, credentialError = null;
        try {
            ({ credentials } = await issueOrReuse(patientId, 'patient'));
        } catch (e) {
            credentialError = e.message;
            console.error('[PATIENTS] Credential issuance failed:', e.message);
        }

        res.status(created ? 201 : 200).json({
            success: true,
            message: created ? 'Patient registered' : 'Patient already registered',
            patient,
            credentials,
            ...(credentialError ? { credentialError } : {})
        });

    } catch (err) {
        console.error('[PATIENTS] Register error:', err.message);
        res.status(500).json({ success: false, message: 'Server error', detail: err.message });
    }
});

// Patient login with PIN authentication.
router.post('/login', async (req, res) => {
    try {
        const { patientId, pin } = req.body;

        if (!patientId) {
            return res.status(400).json({ success: false, message: 'patientId is required' });
        }

        const patient = await Patient.findOne({ patientId })
            .populate({ path: 'details', options: { sort: { createdAt: -1 } } });

        if (!patient) {
            return res.status(404).json({ success: false, message: 'Patient ID not found. Please register first.' });
        }

        const err = await checkPin(patient, pin);
        if (err) return res.status(err.status).json({ success: false, message: err.message });

        // Credentials returned for authorized patient session
        let credentials = null;
        try {
            credentials = await getUsableCredentials(patientId, 'patient');
        } catch (e) {
            console.error('[PATIENTS] Credential fetch failed:', e.message);
        }

        res.json({
            success: true,
            message: 'Login successful',
            patient,
            credentials
        });
    } catch (err) {
        console.error('[PATIENTS] Login error:', err.message);
        res.status(500).json({ success: false, message: 'Server error', detail: err.message });
    }
});

// Get patient profile with their full details history populated.
// With the patient's PIN in the x-pin header, also returns their credentials (incl. private key).
// Without a PIN, returns the profile only (locked down in a later stage).
router.get('/:patientId', async (req, res) => {
    try {
        const patient = await Patient.findOne({ patientId: req.params.patientId })
            .populate({ path: 'details', options: { sort: { createdAt: -1 } } });

        if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });

        const pin = req.headers['x-pin'];
        let credentials = null;

        if (pin) {
            const err = await checkPin(patient, pin);
            if (err) return res.status(err.status).json({ success: false, message: err.message });

            try {
                credentials = await getUsableCredentials(req.params.patientId, 'patient');
            } catch (e) {
                console.error('[PATIENTS] Credential fetch failed:', e.message);
            }
        }

        res.json({ success: true, patient, credentials });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
