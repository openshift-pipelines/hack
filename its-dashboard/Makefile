PORT ?= 8080
SITE_DIR ?= _site

.PHONY: serve site data test check help

## serve: build the full Pages site (ITS + Component Monitor tabs) and serve it on http://localhost:$(PORT)
serve: site
	@echo "Serving http://localhost:$(PORT)  (Ctrl-C to stop)"
	python3 -m http.server $(PORT) --bind 127.0.0.1 --directory $(SITE_DIR)

## site: assemble the exact site the workflows deploy, into $(SITE_DIR)
##       (fresh its-data.json via your `gh` login when available, else the live one)
site:
	@rm -f .its-data.json
	@if command -v gh >/dev/null && gh auth token >/dev/null 2>&1; then \
		GITHUB_TOKEN=$$(gh auth token) node generate-data.mjs .its-data.json; \
	fi
	@if [ -f .its-data.json ]; then \
		PREFER_LIVE_DATA=1 ITS_DATA_FILE=.its-data.json ./assemble-site.sh $(SITE_DIR); \
	else \
		PREFER_LIVE_DATA=1 ./assemble-site.sh $(SITE_DIR); \
	fi
	@rm -f .its-data.json

## data: write a fresh snapshot to its-data.json (needs `gh auth login`)
data:
	GITHUB_TOKEN=$$(gh auth token) node generate-data.mjs its-data.json

## test: unit tests for the data model (real check-run fixtures)
test:
	node --test test/model.test.mjs test/components-model.test.mjs

## check: syntax-check the browser modules and the shell scripts
check:
	node --check public/app.js
	node --check public/model.js
	node --check public/config.js
	node --check public/github.js
	node --check public/ui.js
	node --check public/components.js
	node --check public/components-model.js
	node --check generate-data.mjs
	bash -n assemble-site.sh
	bash -n ticker.sh

help:
	@grep -E '^##' Makefile | sed 's/^## \{0,1\}//'
