const mongoose = require('mongoose');

// A full nursing visit record — one per form submission from NursingDevice.
const recordSchema = new mongoose.Schema({
    patientId: {
        type: String,
        required: true,
        trim: true
    },
    nurseId: {
        type: String,
        required: true,
        trim: true
    },
    // date + time are the visit time (not upload time); fixed-width so they sort as text.
    date: {
        type: String,   // yyyy-MM-dd
        required: true,
        match: /^\d{4}-\d{2}-\d{2}$/
    },
    time: {
        type: String,   // HH:mm
        required: true,
        match: /^\d{2}:\d{2}$/
    },
    bp: {
        type: String    // e.g. "120/80"
    },
    hr: {
        type: Number    // beats per minute
    },
    rr: {
        type: Number    // breaths per minute (respiratory rate)
    },
    temp: {
        type: Number    // body temperature
    },
    oxygenLevel: {
        type: Number    // oxygen saturation (% SpO2)
    },
    obs: {
        type: String    // observations / description
    },
    med: {
        type: String    // medication
    }
}, { timestamps: true });

// One visit per patient + nurse + minute: a CAD retry of the same visit is a no-op.
recordSchema.index({ patientId: 1, nurseId: 1, date: 1, time: 1 }, { unique: true });

// Newest visit first. Upload time (createdAt) only breaks ties, since the CAD uploads offline notes late.
recordSchema.query.newestFirst = function () {
    return this.sort({ date: -1, time: -1, createdAt: -1 });
};

module.exports = mongoose.model('Record', recordSchema);
