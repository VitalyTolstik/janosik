import "./utils/global-diagnostics";
import { mountApp } from "./mount-app";
import "./index.css";

void mountApp({ slots: {}, base: import.meta.env.BASE_URL });
