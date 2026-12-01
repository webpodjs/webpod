// Fixture origins; must match playwright.config.ts / server.mjs defaults.
const host = process.env.HOST ?? 'localhost';

export const ports = {
  static: Number(process.env.PORT ?? 4173),
  echo: Number(process.env.ECHO_PORT ?? 4174),
  tls: Number(process.env.TLS_PORT ?? 4175),
  proxy: Number(process.env.PROXY_PORT ?? 4176),
  preview: Number(process.env.PREVIEW_PORT ?? 4177),
  exec: Number(process.env.EXEC_PORT ?? 4178),
};

export const BASE = `http://${host}:${ports.static}`;
export const ECHO = `http://${host}:${ports.echo}`;
export const ECHO_WS = `ws://${host}:${ports.echo}`;
export const TLS = `https://${host}:${ports.tls}`;
/** Preview origin (SDK preview relay): another site than the static pages on localhost. */
export const PREVIEW = `http://127.0.0.1:${ports.preview}`;
/** Execution origin (BootOptions.executionOrigin): another site than the static pages on localhost. */
export const EXEC = `http://127.0.0.1:${ports.exec}`;
