COMPOSE_FILE := infra/docker-compose.yml
POSTGRES_USER ?= pay402
POSTGRES_DB ?= pay402_dev
ANVIL_RPC_URL ?= http://127.0.0.1:8545
ANVIL_DOCKER_NETWORK ?= infra_default
ANVIL_DOCKER_RPC_URL ?= http://pay402-anvil:8545
FOUNDRY_IMAGE ?= ghcr.io/foundry-rs/foundry:latest
FOUNDRY_SVM_VOLUME ?= pay402_foundry_svm
SLITHER_VENV ?= $(HOME)/.local/share/pay402-slither-venv
DEFAULT_ANVIL_TREASURY ?= 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
SEPOLIA_RPC_URL ?= https://sepolia.base.org
SEPOLIA_ENV_FILE ?= .env.sepolia
SEPOLIA_BROADCAST ?= 1

# Detect genuine Foundry `forge` (avoids colliding with Laravel Forge CLI on PATH).
DETECT_FOUNDRY = \
	FOUNDRY_BIN=""; \
	if [ -x "$(HOME)/.foundry/bin/forge" ] && "$(HOME)/.foundry/bin/forge" --version 2>/dev/null | grep -qi "forge Version"; then \
		FOUNDRY_BIN="$(HOME)/.foundry/bin"; \
	elif command -v forge >/dev/null 2>&1 && forge --version 2>/dev/null | grep -qi "forge Version"; then \
		FOUNDRY_BIN="$$(dirname "$$(command -v forge)")"; \
	fi

.PHONY: infra-up infra-down migrate check test contracts-build contracts-test contracts-slither contracts-deploy-local contracts-deploy-sepolia e2e-phase2 sdk-python-test sdk-ts-test e2e-phase3 dashboard-check dashboard-test dashboard-build e2e-phase4 security-test load-test e2e-agent monitor-test docker-build-prod e2e-phase6 e2e-sepolia

infra-up:
	docker compose -f $(COMPOSE_FILE) up -d --wait
	docker compose -f $(COMPOSE_FILE) ps

infra-down:
	docker compose -f $(COMPOSE_FILE) down

migrate:
	@set -e; \
	for f in infra/migrations/*.sql; do \
		echo "Applying $$f ..."; \
		docker compose -f $(COMPOSE_FILE) exec -T postgres \
			psql -v ON_ERROR_STOP=1 -U $(POSTGRES_USER) -d $(POSTGRES_DB) < "$$f"; \
	done

check:
	cargo fmt --all -- --check
	cargo clippy --workspace --all-targets -- -D warnings

test:
	cargo test --workspace

contracts-build:
	@set -e; $(DETECT_FOUNDRY); \
	if [ -n "$$FOUNDRY_BIN" ]; then \
		cd contracts && "$$FOUNDRY_BIN/forge" build --sizes; \
	else \
		docker run --rm --entrypoint "" -v "$(CURDIR)/contracts:/work" -v "$(FOUNDRY_SVM_VOLUME):/home/foundry/.svm" -w /work $(FOUNDRY_IMAGE) forge build --sizes; \
	fi

contracts-test:
	@set -e; $(DETECT_FOUNDRY); \
	if [ -n "$$FOUNDRY_BIN" ]; then \
		cd contracts && "$$FOUNDRY_BIN/forge" test -vvv; \
	else \
		docker run --rm --entrypoint "" -v "$(CURDIR)/contracts:/work" -v "$(FOUNDRY_SVM_VOLUME):/home/foundry/.svm" -w /work $(FOUNDRY_IMAGE) forge test -vvv; \
	fi

contracts-slither:
	@set -e; \
	if [ -x "$(SLITHER_VENV)/bin/slither" ]; then \
		SLITHER_BIN="$(SLITHER_VENV)/bin/slither"; \
		EXTRA_PATH="$(SLITHER_VENV)/bin"; \
	elif command -v slither >/dev/null 2>&1; then \
		SLITHER_BIN="$$(command -v slither)"; \
		EXTRA_PATH=""; \
	else \
		echo "ERROR: slither not found. Install into $(SLITHER_VENV) or PATH." >&2; \
		exit 1; \
	fi; \
	$(DETECT_FOUNDRY); \
	SHIM_DIR=""; \
	cleanup() { if [ -n "$$SHIM_DIR" ]; then rm -rf "$$SHIM_DIR"; fi; }; \
	trap cleanup EXIT; \
	if [ -n "$$FOUNDRY_BIN" ]; then \
		PATH="$$FOUNDRY_BIN:$${EXTRA_PATH:+$$EXTRA_PATH:}$$PATH"; \
	else \
		SHIM_DIR="$$(mktemp -d)"; \
		printf '#!/bin/sh\nexec docker run --rm --entrypoint forge -v "%s:%s" -v "%s:/home/foundry/.svm" -w "%s" "%s" "$$@"\n' \
			"$(CURDIR)/contracts" "$(CURDIR)/contracts" "$(FOUNDRY_SVM_VOLUME)" "$(CURDIR)/contracts" "$(FOUNDRY_IMAGE)" \
			> "$$SHIM_DIR/forge"; \
		chmod +x "$$SHIM_DIR/forge"; \
		PATH="$$SHIM_DIR:$${EXTRA_PATH:+$$EXTRA_PATH:}$$PATH"; \
	fi; \
	export PATH; \
	cd contracts && "$$SLITHER_BIN" . \
		--filter-paths "lib/|test/|script/" \
		--exclude-dependencies \
		--fail-medium

contracts-deploy-local:
	@set -e; $(DETECT_FOUNDRY); \
	if [ -n "$$FOUNDRY_BIN" ]; then \
		OUT=$$(cd contracts && "$$FOUNDRY_BIN/forge" script script/DeployLocalAnvil.s.sol:DeployLocalAnvil \
			--rpc-url "$(ANVIL_RPC_URL)" --broadcast 2>&1); \
		echo "$$OUT"; \
		USDC_ADDR=$$(echo "$$OUT" | awk '/MockUSDC:/ {print $$NF}' | tail -n 1); \
		SPLITTER_ADDR=$$(echo "$$OUT" | awk '/PaymentSplitter:/ {print $$NF}' | tail -n 1); \
		CAST_CMD="$$FOUNDRY_BIN/cast"; \
		RPC_CHECK="$(ANVIL_RPC_URL)"; \
	else \
		OUT=$$(docker run --rm --network "$(ANVIL_DOCKER_NETWORK)" --entrypoint "" \
			-v "$(CURDIR)/contracts:/work" -v "$(FOUNDRY_SVM_VOLUME):/home/foundry/.svm" -w /work $(FOUNDRY_IMAGE) \
			forge script script/DeployLocalAnvil.s.sol:DeployLocalAnvil \
			--rpc-url "$(ANVIL_DOCKER_RPC_URL)" --broadcast 2>&1); \
		echo "$$OUT"; \
		USDC_ADDR=$$(echo "$$OUT" | awk '/MockUSDC:/ {print $$NF}' | tail -n 1); \
		SPLITTER_ADDR=$$(echo "$$OUT" | awk '/PaymentSplitter:/ {print $$NF}' | tail -n 1); \
		CAST_CMD="docker run --rm --network $(ANVIL_DOCKER_NETWORK) --entrypoint cast $(FOUNDRY_IMAGE)"; \
		RPC_CHECK="$(ANVIL_DOCKER_RPC_URL)"; \
	fi; \
	if [ -z "$$USDC_ADDR" ] || [ -z "$$SPLITTER_ADDR" ]; then \
		echo "ERROR: Could not parse deployed MockUSDC/PaymentSplitter addresses." >&2; \
		exit 1; \
	fi; \
	echo "=== cast call verification ==="; \
	MAX_FEE=$$($$CAST_CMD call "$$SPLITTER_ADDR" "MAX_FEE_BPS()(uint16)" --rpc-url "$$RPC_CHECK"); \
	USDC_READ=$$($$CAST_CMD call "$$SPLITTER_ADDR" "USDC()(address)" --rpc-url "$$RPC_CHECK"); \
	TREASURY_READ=$$($$CAST_CMD call "$$SPLITTER_ADDR" "treasury()(address)" --rpc-url "$$RPC_CHECK"); \
	echo "MAX_FEE_BPS() = $$MAX_FEE"; \
	echo "USDC()        = $$USDC_READ"; \
	echo "treasury()    = $$TREASURY_READ"; \
	test "$$MAX_FEE" = "500"; \
	test "$$(echo "$$USDC_READ" | tr '[:upper:]' '[:lower:]')" = "$$(echo "$$USDC_ADDR" | tr '[:upper:]' '[:lower:]')"; \
	EXPECTED_TREASURY="$${TREASURY_ADDRESS:-$(DEFAULT_ANVIL_TREASURY)}"; \
	test "$$(echo "$$TREASURY_READ" | tr '[:upper:]' '[:lower:]')" = "$$(echo "$$EXPECTED_TREASURY" | tr '[:upper:]' '[:lower:]')"; \
	echo "OK: Local Anvil deployment verified."

e2e-phase2:
	bash tests/scripts/e2e-phase2.sh

sdk-python-test:
	@set -e; \
	if [ ! -x packages/sdk-python/.venv/bin/pytest ]; then \
		python3 -m venv packages/sdk-python/.venv; \
		packages/sdk-python/.venv/bin/pip install --upgrade pip; \
		packages/sdk-python/.venv/bin/pip install -e "packages/sdk-python[dev]"; \
	fi; \
	packages/sdk-python/.venv/bin/pytest packages/sdk-python/tests -v

sdk-ts-test:
	@set -e; \
	cd packages/sdk-ts && \
	if [ -f package-lock.json ] || ! command -v pnpm >/dev/null 2>&1; then \
		if [ ! -d node_modules ]; then npm install --no-audit --no-fund; fi; \
		npm run typecheck && npm test && npm run build; \
	else \
		if [ ! -d node_modules ]; then pnpm install --no-frozen-lockfile; fi; \
		pnpm typecheck && pnpm test && pnpm build; \
	fi

e2e-phase3:
	bash tests/scripts/e2e-phase3.sh

dashboard-check:
	@set -e; \
	cd apps/dashboard && \
	if [ ! -d node_modules ]; then npm install --no-audit --no-fund; fi && \
	npm run typecheck

dashboard-test:
	@set -e; \
	cd apps/dashboard && \
	if [ ! -d node_modules ]; then npm install --no-audit --no-fund; fi && \
	npm test

dashboard-build:
	@set -e; \
	cd apps/dashboard && \
	if [ ! -d node_modules ]; then npm install --no-audit --no-fund; fi && \
	npm run build

e2e-phase4:
	bash tests/scripts/e2e-phase4.sh

security-test:
	bash tests/security/security-test.sh

load-test:
	bash tests/load/load-test.sh

e2e-agent:
	bash tests/agent-e2e/e2e-agent.sh

monitor-test:
	@set -e; \
	if [ -x packages/sdk-python/.venv/bin/pytest ]; then \
		packages/sdk-python/.venv/bin/pytest infra/monitor/test_watchdog.py -v; \
	else \
		pytest infra/monitor/test_watchdog.py -v; \
	fi

docker-build-prod:
	@set -e; \
	docker build -f infra/docker/proxy.Dockerfile -t pay402-proxy:prod .; \
	docker build -f infra/docker/settler.Dockerfile -t pay402-settler:prod .; \
	docker build -f infra/docker/dashboard.Dockerfile -t pay402-dashboard:prod .; \
	echo "=== Production image sizes & user UIDs ==="; \
	for img in pay402-proxy:prod pay402-settler:prod pay402-dashboard:prod; do \
		USER_CFG="$$(docker inspect --format '{{.Config.User}}' "$$img")"; \
		SIZE="$$(docker image inspect --format '{{.Size}}' "$$img")"; \
		echo "$$img user=$$USER_CFG bytes=$$SIZE"; \
		case "$$USER_CFG" in \
			65532|65532:65532|nonroot) ;; \
			*) echo "ERROR: $$img runs as non-expected user $$USER_CFG" >&2; exit 1 ;; \
		esac; \
	done; \
	echo "=== Verifying zero /bin/sh in Rust distroless images ==="; \
	for img in pay402-proxy:prod pay402-settler:prod; do \
		if docker run --rm --entrypoint /bin/sh "$$img" -c "echo fail" >/dev/null 2>&1; then \
			echo "ERROR: $$img contains /bin/sh!" >&2; \
			exit 1; \
		fi; \
		echo "$$img: no /bin/sh confirmed"; \
	done; \
	echo "=== Validating infra/docker-compose.prod.yml ==="; \
	POSTGRES_PASSWORD=ci_dummy_pg \
	REDIS_PASSWORD=ci_dummy_redis \
	RPC_URL=https://mainnet.base.org \
	SPLITTER_CONTRACT_ADDRESS=0x1111111111111111111111111111111111111111 \
	AWS_KMS_KEY_ID=alias/ci-dummy-key \
	AWS_ACCESS_KEY_ID=ci_dummy_access \
	AWS_SECRET_ACCESS_KEY=ci_dummy_secret \
	PAY402_GATEWAY_PUBLIC_URL=https://pay402.example.com \
	docker compose -f infra/docker-compose.prod.yml config --quiet; \
	echo "OK: all 3 hardened production images & compose config verified."

e2e-phase6:
	bash tests/scripts/e2e-phase6.sh

contracts-deploy-sepolia:
	@set -e; \
	if [ -f "$(SEPOLIA_ENV_FILE)" ]; then \
		set -a; . "$(SEPOLIA_ENV_FILE)"; set +a; \
	fi; \
	RPC_TARGET="$${RPC_URL:-$(SEPOLIA_RPC_URL)}"; \
	for var in DEPLOYER_PRIVATE_KEY OWNER_ADDRESS TREASURY_ADDRESS RELAYER_ADDRESS; do \
		eval "val=\"\$$$${var}:-\""; \
		if [ -z "$$val" ]; then \
			echo "ERROR: $$var is not set (populate $(SEPOLIA_ENV_FILE) or export it)." >&2; \
			exit 1; \
		fi; \
	done; \
	export DEPLOYER_PRIVATE_KEY OWNER_ADDRESS TREASURY_ADDRESS RELAYER_ADDRESS ETHERSCAN_API_KEY; \
	$(DETECT_FOUNDRY); \
	run_forge() { \
		if [ -n "$$FOUNDRY_BIN" ]; then \
			(cd contracts && "$$FOUNDRY_BIN/forge" "$$@"); \
		else \
			docker run --rm --entrypoint "" \
				-e DEPLOYER_PRIVATE_KEY \
				-e OWNER_ADDRESS \
				-e TREASURY_ADDRESS \
				-e RELAYER_ADDRESS \
				-e ETHERSCAN_API_KEY \
				-v "$(CURDIR)/contracts:/work" \
				-v "$(FOUNDRY_SVM_VOLUME):/home/foundry/.svm" \
				-w /work $(FOUNDRY_IMAGE) \
				forge "$$@"; \
		fi; \
	}; \
	echo "=== [1/2] Base Sepolia dry-run simulation (no broadcast) ==="; \
	run_forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
		--rpc-url "$$RPC_TARGET" --chain 84532; \
	if [ "$(SEPOLIA_BROADCAST)" = "1" ] || [ "$(SEPOLIA_BROADCAST)" = "true" ]; then \
		echo "=== [2/2] Base Sepolia broadcast deployment ==="; \
		if [ -n "$${ETHERSCAN_API_KEY:-}" ]; then \
			echo "ETHERSCAN_API_KEY detected: enabling automatic --verify (--verifier etherscan --chain 84532)."; \
			run_forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
				--rpc-url "$$RPC_TARGET" --chain 84532 --broadcast --verify --verifier etherscan; \
		else \
			echo "NOTICE: ETHERSCAN_API_KEY is empty; deploying without automatic contract verification."; \
			run_forge script script/DeployBaseSepolia.s.sol:DeployBaseSepolia \
				--rpc-url "$$RPC_TARGET" --chain 84532 --broadcast; \
		fi; \
	else \
		echo "SEPOLIA_BROADCAST=$(SEPOLIA_BROADCAST): skipping broadcast (dry-run only)."; \
	fi

e2e-sepolia:
	bash tests/scripts/e2e-sepolia-canary.sh

