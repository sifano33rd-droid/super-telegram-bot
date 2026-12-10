/** Production socket for SMTP (implicit TLS, e.g. smtp.gmail.com:465). Only imported by the Worker entry. */
import { connect } from "cloudflare:sockets";
import type { SmtpConnect } from "./smtp";

export const cfSmtpConnect: SmtpConnect = (host, port) =>
	connect({ hostname: host, port }, { secureTransport: "on", allowHalfOpen: false }) as unknown as ReturnType<SmtpConnect>;
