const express = require('express');
const router = express.Router();
const Record = require('../models/Record');
const Nurse = require('../models/Nurse');
const { checkPin, authorizeRead } = require('../services/pinAuth');

const deny = (res, e) => res.status(e.status).json({ success: false, message: e.message });

// Submit a structured nursing visit record. The uploading nurse proves who they are
// with their PIN in the x-pin header. Re-sending the same visit returns 200, not a copy.
router.post('/', async (req, res) => {
    try {
        const { patientId, nurseId, date, time, bp, hr, rr, temp, obs, med, oxygenLevel, spo2 } = req.body;
        const resolvedOxygen = (oxygenLevel !== undefined && oxygenLevel !== null) ? oxygenLevel : spo2;

        if (!patientId || !nurseId || !date || !time) {
            return res.status(400).json({ success: false, message: 'patientId, nurseId, date, and time are required' });
        }

        const nurse = await Nurse.findOne({ nurseId });
        if (!nurse) return deny(res, { status: 401, message: 'Unknown nurse' });
        const err = await checkPin(nurse, req.headers['x-pin']);
        if (err) return deny(res, err);

        const visit = { patientId, nurseId, date, time };
        try {
            const record = await Record.create({ ...visit, bp, hr, rr, temp, oxygenLevel: resolvedOxygen, obs, med });
            res.status(201).json({ success: true, message: 'Record saved', recordId: record._id });
        } catch (e) {
            if (e.code !== 11000) throw e;
            const existing = await Record.findOne(visit);
            res.json({ success: true, message: 'Record already stored', recordId: existing?._id });
        }

    } catch (err) {
        if (err.name === 'ValidationError') {
            // date must be yyyy-MM-dd and time HH:mm (schema `match`), numbers must be numbers.
            return res.status(400).json({ success: false, message: `Invalid fields: ${Object.keys(err.errors).join(', ')}` });
        }
        console.error('[RECORDS] Post error:', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get all records for a patient, newest first. Patient or nurse PIN required.
router.get('/:patientId', async (req, res) => {
    try {
        const auth = await authorizeRead(req, req.params.patientId);
        if (auth.error) return deny(res, auth.error);
        const records = await Record.find({ patientId: req.params.patientId }).newestFirst();
        res.json({ success: true, count: records.length, records });
    } catch (err) {
        console.error('[RECORDS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// Get the most recent record for a patient. Patient or nurse PIN required.
router.get('/:patientId/latest', async (req, res) => {
    try {
        const auth = await authorizeRead(req, req.params.patientId);
        if (auth.error) return deny(res, auth.error);
        const record = await Record.findOne({ patientId: req.params.patientId }).newestFirst();
        if (!record) return res.status(404).json({ success: false, message: 'No records found' });
        res.json({ success: true, record });
    } catch (err) {
        console.error('[RECORDS]', err.message);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

module.exports = router;
