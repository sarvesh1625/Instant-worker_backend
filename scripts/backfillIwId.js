// One-time: gives every existing user an Instant Worker ID.   Run from the server folder:  node scripts/backfillIwId.js
// Safe to run twice (it only touches users with no ID). Uses updateOne so it does not trigger any other save logic.
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const users = await User.find({ $or: [{ iwId: { $exists: false } }, { iwId: null }, { iwId: '' }] }).select('_id role accountType');
  console.log(`Users without an ID: ${users.length}`);
  let n = 0;
  for (const u of users) {
    const iwId = await User.makeIwId(u.role, u.accountType);
    await User.updateOne({ _id: u._id }, { $set: { iwId } });
    n++;
  }
  console.log(`Done. IDs given: ${n}`);
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });