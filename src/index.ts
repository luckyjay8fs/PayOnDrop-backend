import cors from "cors";
import express from "express";
import { getBackendEnv } from "./config/env.js";
import { adminRouter } from "./routes/admin.js";
import { cronRouter } from "./routes/cron.js";
import { healthRouter } from "./routes/health.js";
import { ordersRouter } from "./routes/orders.js";
import { paymentsRouter } from "./routes/payments.js";
import { walletRouter } from "./routes/wallet.js";

const env = getBackendEnv();
const app = express();

app.use(
  cors({
    origin: env.frontendUrl,
    credentials: true,
  })
);
app.use(express.json());

app.use("/health", healthRouter);
app.use("/api/admin", adminRouter);
app.use("/api/cron", cronRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/payments", paymentsRouter);
app.use("/api/wallet", walletRouter);

app.listen(env.port, () => {
  console.log(`PayOnDrop backend listening on http://localhost:${env.port}`);
});
