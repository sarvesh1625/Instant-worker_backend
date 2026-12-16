const express = require('express');
const router  = express.Router();
const {
  adminLogin, getDashboardStats,
  getAllUsers, getUserDetail, suspendUser, banUser, reactivateUser,
  updateUserByAdmin, createUserByAdmin, deleteUserByAdmin,
  getUserConversations, getConversationMessages,
  getPendingVerifications, approveVerification, rejectVerification,
  getAllReports, resolveReport,
  getAllJobs, deleteJob,
} = require('../controllers/adminController');
const {
  getAllSkillsAdmin, createSkill, updateSkill, deleteSkill,
} = require('../controllers/skillController');
const {
  adminListPending, adminResolvePayment, adminSetPostingOverride, adminTogglePaymentOtp,
} = require('../controllers/paymentController');
const { protect } = require('../middleware/auth');
const { adminOnly } = require('../middleware/adminAuth');
const { getSettings, toggleSubscriptions } = require('../controllers/platformSettingsController');
const { adminGet: getWageGuide, adminSave: saveWageGuide } = require('../controllers/wageGuideController');
const { listCompanies, approveCompany, rejectCompany, platformStats } = require('../controllers/adminCompanyController');
// const {
//   getAllPlansAdmin, createPlan, updatePlan, deactivatePlan, getAllSubscriptions, grantSubscription,
// } = require('../controllers/adminSubscriptionController');

const {
  getAllPlansAdmin, createPlan, updatePlan, deactivatePlan, getAllSubscriptions, grantSubscription,
  adminCancelSubscription, getLeaderboard,
} = require('../controllers/adminSubscriptionController');


router.post('/login', adminLogin);
router.use(protect, adminOnly);

router.get('/dashboard', getDashboardStats);

router.get('/users',                     getAllUsers);
router.post('/users',                    createUserByAdmin);
router.get('/users/:id',                 getUserDetail);
router.put('/users/:id',                 updateUserByAdmin);
router.delete('/users/:id',              deleteUserByAdmin);
router.patch('/users/:id/suspend',       suspendUser);
router.patch('/users/:id/ban',           banUser);
router.patch('/users/:id/reactivate',    reactivateUser);
router.get('/users/:id/conversations',   getUserConversations);

router.get('/chat/:conversationId', getConversationMessages);

router.get('/verifications',                        getPendingVerifications);
router.patch('/verifications/:userId/approve',       approveVerification);
router.patch('/verifications/:userId/reject',        rejectVerification);

// NEW — company verification (checked by our team within 5 days)
router.get('/platform-stats',                   platformStats);
router.get('/companies',                       listCompanies);
router.patch('/companies/:userId/approve',     approveCompany);
router.patch('/companies/:userId/reject',      rejectCompany);

router.get('/reports',               getAllReports);
router.patch('/reports/:id/resolve', resolveReport);

router.get('/jobs',        getAllJobs);
router.delete('/jobs/:id', deleteJob);

// NEW — skill management
router.get('/skills',           getAllSkillsAdmin);
router.post('/skills',          createSkill);
router.patch('/skills/:id',     updateSkill);
router.delete('/skills/:id',    deleteSkill);
router.get('/settings',              getSettings);
router.patch('/settings/subscriptions', toggleSubscriptions);

// Wage guide (usual daily pay per skill and city — a hint for posters)
router.get('/wage-guide', getWageGuide);
router.put('/wage-guide', saveWageGuide);

router.get('/subscriptions/plans',      getAllPlansAdmin);
router.post('/subscriptions/plans',     createPlan);
router.patch('/subscriptions/plans/:id',updatePlan);
router.delete('/subscriptions/plans/:id',deactivatePlan);
router.get('/subscriptions',            getAllSubscriptions);
router.post('/subscriptions/grant',     grantSubscription);
router.post('/subscriptions/:id/cancel', adminCancelSubscription);
router.get('/leaderboard', getLeaderboard);

// Payment-OTP controls
router.get('/payments',                             adminListPending);
router.patch('/payments/:jobId/:workerId/resolve',  adminResolvePayment);
router.patch('/users/:id/posting-override',         adminSetPostingOverride);
router.patch('/settings/payment-otp',               adminTogglePaymentOtp);

module.exports = router;