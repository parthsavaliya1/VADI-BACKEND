const express = require("express");
const cors = require("cors");
const path = require("path");
require("dotenv").config();

const connectDB = require("./config/db");
const ensureAdmin = require("./utils/ensureAdmin");

const productRoutes = require("./routes/productRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const bannerRoutes = require("./routes/bannerRoutes");
const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const addressRoute = require("./routes/addressRoute");
const orderRoute = require("./routes/orderRoute");
const paymentRoute = require("./routes/paymentRoute");
const cartRoute = require("./routes/cartRoute");
const reviewRoute = require("./routes/reviewRoute");
const adminAuthRoutes = require("./routes/adminAuthRoutes");
const adminRoutes = require("./routes/adminRoutes");
const sellerRoutes = require("./routes/sellerRoutes");
const dealSettingsRoutes = require("./routes/dealSettingsRoutes");
const homeSectionSettingsRoutes = require("./routes/homeSectionSettingsRoutes");
const appThemeRoutes = require("./routes/appThemeRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const appConfigRoutes = require("./routes/appConfigRoutes");
const driverAuthRoutes = require("./routes/driverAuthRoutes");
const adminPanelRoutes = require("./routes/adminPanelRoutes");
const walletRoutes = require("./routes/walletRoutes");
const uploadRoutes = require("./routes/uploadRoutes");
const feeRoutes = require("./routes/feeRoutes");
const couponRoutes = require("./routes/couponRoutes");
const wishlistRoutes = require("./routes/wishlistRoutes");
const supportRoutes = require("./routes/supportRoutes");
const { runDueOrderNotifications } = require("./utils/orderNotify");
const { runDueReminders } = require("./utils/repeatReminders");

const { runSearchNotifications } = require("./utils/searchNotifications");
const app = express();
app.set("trust proxy", 1);

const allowedOrigins = [
  "http://localhost:3000",
  "http://localhost:3002",
  "http://localhost:5173",
  "http://localhost:4173",
  "https://vadindia.com",
  "https://api.product.vadindia.com",
  "https://www.vadindia.com",
  "https://vadi-admin.onrender.com",
  "https://productadmin.vadindia.com",
  ...(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
];

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
);

app.use("/payments/webhook/razorpay", express.raw({ type: "application/json" }));
app.use(express.json());

// Bootstrap: app reads Remote Config via Admin (RN cannot use Firebase JS Remote Config)
app.use(appConfigRoutes);

// 🔥 serve uploads FIRST
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const mobileAccess = require('./middleware/mobileAccess');
const { adminOnly } = require('./middleware/sessionAuth');
const publicReadAdminWrite = (req, res, next) => ['GET','HEAD','OPTIONS'].includes(req.method) ? next() : adminOnly(req, res, next);
app.use(require('./routes/publicPolicyRoutes'));

app.use('/api/uploads', mobileAccess('uploads'), uploadRoutes);
app.use("/products", mobileAccess('products'), productRoutes);
app.use("/categories", publicReadAdminWrite, categoryRoutes);
app.use("/banners", bannerRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/users", mobileAccess('users'), userRoutes);
app.use("/addresses", mobileAccess('addresses'), addressRoute);
app.use("/orders", mobileAccess('orders'), orderRoute);
app.use("/payments", mobileAccess('payments'), paymentRoute);
app.use("/wallet", mobileAccess('wallet'), walletRoutes);
app.use("/cart", mobileAccess('cart'), cartRoute);
app.use("/fees", feeRoutes);
app.use("/coupons", couponRoutes);
app.use("/wishlist", mobileAccess('wishlist'), wishlistRoutes);
app.use("/support", mobileAccess('support'), supportRoutes);
app.use("/reviews", mobileAccess('reviews'), reviewRoute);
app.use("/sellers", mobileAccess('sellers'), sellerRoutes);
app.use("/api/admin/reviewers", require("./routes/adminReviewerRoutes"));
app.use("/api/admin", adminAuthRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/admin", adminPanelRoutes);
app.use("/deal-settings", publicReadAdminWrite, dealSettingsRoutes);
app.use("/home-section-settings", publicReadAdminWrite, homeSectionSettingsRoutes);
// Public colour theme — read-only from any origin (website, app). Changes go through /api/admin/app-theme.
app.use(
  "/app-theme",
  cors(),
  (req, res, next) =>
    req.method === "GET" || req.method === "OPTIONS"
      ? next()
      : res.status(405).json({ success: false, message: "Method not allowed" }),
  appThemeRoutes
);
app.use("/search-history", require("./routes/searchHistoryRoutes"));
app.use("/notifications", mobileAccess('notifications'), notificationRoutes);
app.use("/api/driver", driverAuthRoutes);
app.use("/after-sales", require("./routes/returnFulfillmentRoutes"));

app.get("/", (req, res) => {
  res.send("VADI Backend running 🚀");
});

const PORT = process.env.PORT || 5000;
const razorpayKey = process.env.RAZORPAY_KEY_ID || "";
async function start() {
  await connectDB();
  await ensureAdmin();
  // Build the unique job/notice indexes before any worker or HTTP writer runs.
  await require('./models/OrderStatusNotice').init();
  await require('./models/Notification').init();
  await require('./models/Wallet').init();
  await require('./models/WalletTransaction').init();
  const walletOperations = require('./utils/walletOperations');
  let walletCheckRunning = false;
  const checkWalletOperations = async () => {
    if (walletCheckRunning) return;
    walletCheckRunning = true;
    try { await walletOperations.runDue(); } catch (error) { console.error('Wallet reconciliation:', error.message); }
    finally { walletCheckRunning = false; }
  };
  void checkWalletOperations();
  setInterval(checkWalletOperations, 60000).unref();
  await require('./models/CodOnlineAttempt').init();
  const codOnline = require('./utils/codOnlinePayment');
  let codCheckRunning = false;
  const checkCodPayments = async () => {
    if (codCheckRunning) return;
    codCheckRunning = true;
    try { await codOnline.runDue(); } catch (error) { console.error('COD payment reconciliation:', error.message); }
    finally { codCheckRunning = false; }
  };
  void checkCodPayments();
  setInterval(checkCodPayments, 60000).unref();
  const afterSales = require('./utils/orderAfterSales');
  let afterSalesRunning = false;
  const checkAfterSales = async () => {
    if (afterSalesRunning) return;
    afterSalesRunning = true;
    try { await afterSales.runDue(); } catch (error) { console.error('Order refund reconciliation:', error.message); }
    finally { afterSalesRunning = false; }
  };
  void checkAfterSales();
  setInterval(checkAfterSales, 60000).unref();
  let noticesRunning = false;
  const drainOrderNotices = async () => {
    if (noticesRunning) return;
    noticesRunning = true;
    try { await runDueOrderNotifications(); }
    catch (error) { console.error('Order notification queue:', error.message); }
    finally { noticesRunning = false; }
  };
  void drainOrderNotices();
  setInterval(drainOrderNotices, 1000).unref();
  app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(
    razorpayKey
      ? `Razorpay key loaded: ${razorpayKey.slice(0, 12)}…`
      : "Razorpay key missing",
  );
  runDueReminders().catch((error) => console.error("Repeat reminder error:", error.message));
  runSearchNotifications().catch((error) => console.error("Search alerts:", error.message));
  setInterval(() => {
    runSearchNotifications().catch((error) => console.error("Search alerts:", error.message));
  }, 60 * 60 * 1000);
  setInterval(() => {
    runDueReminders().catch((error) => console.error("Repeat reminder error:", error.message));
  }, 15 * 60 * 1000);
});
}

start().catch((error) => {
  console.error('Backend startup failed:', error.message);
  process.exit(1);
});
