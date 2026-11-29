# Build from the repository root:
#   docker build -f crates/webpod-relay/Dockerfile -t webpod-relay .
#   docker run -p 8790:8790 -e WEBPOD_RELAY_SECRET=... webpod-relay
# Terminate TLS in front of it (wss://); the relay itself speaks plain WebSocket.
FROM rust:1-slim AS build
WORKDIR /src
COPY . .
RUN cargo build --release -p webpod-relay

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /src/target/release/webpod-relay /usr/local/bin/webpod-relay
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/webpod-relay", "serve", "--listen", "0.0.0.0:8790", "--secret-env", "WEBPOD_RELAY_SECRET"]
