// READ-ONLY. Changes nothing. Shows, for jobs with an accepted worker, the fields the "Show start code" check needs.
// Run from the server folder:   node -r ./dnsfix.js scripts/checkStartCode.js            (latest 25 jobs)
//                               node -r ./dnsfix.js scripts/checkStartCode.js "Mechanical"   (jobs whose title contains this)
// Never prints the code itself, only whether one exists.
require('dotenv').config();
const mongoose = require('mongoose');

(async () => {
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const word = process.argv[2];
  const q = { 'applicants.status': 'accepted' };
  if (word) q.title = { $regex: word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const jobs = await db.collection('jobs').find(q).sort({ createdAt: -1 }).limit(25).toArray();
  console.log(`Jobs found: ${jobs.length}\n`);
  for (const j of jobs) {
    console.log(`JOB "${j.title}"  id=${j._id}  job.status=${j.status ?? 'MISSING'}  created=${j.createdAt ? new Date(j.createdAt).toISOString().slice(0, 16) : '?'}`);
    for (const a of (j.applicants || [])) {
      if (a.status !== 'accepted') continue;
      const u = a.worker ? await db.collection('users').findOne({ _id: a.worker }, { projection: { name: 1, phone: 1 } }) : null;
      const ws = a.workStatus === undefined || a.workStatus === null ? 'MISSING' : a.workStatus;
      const ok = a.status === 'accepted' && (a.workStatus === 'not_started') && a.contactClosed !== true;
      console.log(`   worker=${u ? u.name : a.worker}  status=${a.status}  workStatus=${ws}  contactClosed=${a.contactClosed === true}  hasStartCode=${!!a.startOtp}  -> start code ${ok ? 'WORKS' : 'FAILS'}`);
    }
    console.log('');
  }
  await mongoose.disconnect();
})().catch(e => { console.error(e); process.exit(1); });