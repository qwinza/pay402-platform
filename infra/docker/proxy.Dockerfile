# syntax=docker/dockerfile:1

FROM rust:1-bookworm AS builder
WORKDIR /app

COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY services ./services
COPY tests/mock-upstream ./tests/mock-upstream

RUN cargo build --release --locked --bin pay402-proxy

FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
COPY --from=builder --chown=65532:65532 /app/target/release/pay402-proxy /usr/local/bin/pay402-proxy

USER 65532:65532
EXPOSE 8080 9101

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/pay402-proxy", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/pay402-proxy"]

