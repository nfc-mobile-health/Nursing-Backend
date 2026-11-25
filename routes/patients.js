const express = require('express');
const router = express.Router();
const Patient = require('../models/Patient');
const Record = require('../models/Record');
const { issueOrReuse, getUsableCredentials } = require('../services/credentialStore');
const { hashPin, isValidPin, checkPin, authorizeRead } = require('../services/pinAuth');

// Profile plus visit summaries, newest first, under the `details` key older apps read.
async function withHistory(patient) {
    const details = await Record.find({ patientId: patient.patientId }).newestFirst()
        .select('patientId nurseId date time bp hr temp oxygenLevel createdAt');
    return { ...patient.toJSON(), details };
}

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
        let created = false;
        if (!patient) {
            try {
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
                created = true;
            } catch (e) {
                // A parallel retry created it first: handle this request as a re-register.
                if (e.code !== 11000) throw e;
                patient = await Patient.findOne({ patientId });
            }
        }
        if (!created) {
            const err = await checkPin(patient, pin);
            if (err) return res.status(err.status).json({ success: false, message: err.message });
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
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Patient login with PIN authentication.
router.post('/login', async (req, res) => {
    try {
        const { patientId, pin } = req.body;

        if (!patientId) {
            return res.status(400).json({ success: false, message: 'patientId is required' });
        }

        const patient = await Patient.findOne({ patientId });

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
            patient: await withHistory(patient),
            credentials
        });
    } catch (err) {
        console.error('[PATIENTS] Login error:', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get patient profile with their visit history.
// Readable by the patient (x-pin) or any nurse (x-nurse-id + x-pin).
// Credentials (incl. private key) are returned only to the patient themselves.
router.get('/:patientId', async (req, res) => {
    try {
        const auth = await authorizeRead(req, req.params.patientId);
        if (auth.error) return res.status(auth.error.status).json({ success: false, message: auth.error.message });

        const patient = await Patient.findOne({ patientId: req.params.patientId });
        if (!patient) return res.status(404).json({ success: false, message: 'Patient not found' });

        let credentials = null;
        if (auth.role === 'patient') {
            try {
                credentials = await getUsableCredentials(req.params.patientId, 'patient');
            } catch (e) {
                console.error('[PATIENTS] Credential fetch failed:', e.message);
            }
        }

        res.json({ success: true, patient: await withHistory(patient), credentials });
    } catch (err) {
        console.error('[PATIENTS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
