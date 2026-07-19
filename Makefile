SHELL := /bin/bash

PNPM := corepack pnpm@11.7.0
CORPUS_INPUT ?= $(CURDIR)/corpus-input
ENV_FILE ?= .env.local

.DEFAULT_GOAL := help
.PHONY: help validate-baseline publish-baseline reindex-baseline

help:
	@printf '%s\n' \
	  'ReguSim corpus commands:' \
	  '  make validate-baseline  Validate corpus-input without changing application data.' \
	  '  make publish-baseline   Publish a new immutable baseline and build its semantic index.' \
	  '  make reindex-baseline   Rebuild the semantic index for the active default baseline.'

validate-baseline:
	@test -f "$(ENV_FILE)" || { echo "Missing $(ENV_FILE)." >&2; exit 1; }
	@test -d "$(CORPUS_INPUT)" || { echo "Missing corpus folder: $(CORPUS_INPUT)" >&2; exit 1; }
	set -a && source "$(ENV_FILE)" && set +a && REGUSIM_CORPUS_INPUT="$(abspath $(CORPUS_INPUT))" $(PNPM) exec tsx scripts/publish-context-pack.ts --check

publish-baseline:
	@test -f "$(ENV_FILE)" || { echo "Missing $(ENV_FILE)." >&2; exit 1; }
	@test -d "$(CORPUS_INPUT)" || { echo "Missing corpus folder: $(CORPUS_INPUT)" >&2; exit 1; }
	set -a && source "$(ENV_FILE)" && set +a && REGUSIM_CORPUS_INPUT="$(abspath $(CORPUS_INPUT))" $(PNPM) exec tsx scripts/publish-context-pack.ts

reindex-baseline:
	@test -f "$(ENV_FILE)" || { echo "Missing $(ENV_FILE)." >&2; exit 1; }
	set -a && source "$(ENV_FILE)" && set +a && $(PNPM) exec tsx scripts/publish-context-pack.ts --reindex-default
