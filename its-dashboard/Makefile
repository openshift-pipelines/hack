PORT ?= 8080
SITE_DIR ?= _site

.PHONY: serve site test check help

## serve: build the full Pages site (ITS + Component Monitor tabs) and serve it on http://localhost:$(PORT)
##        localhost also enables one-click "Rerun now" (Settings -> paste `oc whoami -t`)
serve: site
	@echo "Serving http://localhost:$(PORT)  (Ctrl-C to stop)"
	python3 -m http.server $(PORT) --bind 127.0.0.1 --directory $(SITE_DIR)

## site: assemble the exact site the workflows deploy, into $(SITE_DIR)
site:
	PREFER_LIVE_DATA=1 ./assemble-site.sh $(SITE_DIR)

## test: unit tests for the data model (real check-run fixtures)
test:
	node --test test/model.test.mjs

## check: syntax-check the browser modules and the assemble script
check:
	node --check public/app.js
	node --check public/model.js
	node --check public/config.js
	bash -n assemble-site.sh

help:
	@grep -E '^##' Makefile | sed 's/^## \{0,1\}//'
