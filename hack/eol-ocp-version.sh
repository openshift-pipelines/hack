#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

VERSION=${1:?Usage: eol-ocp-version.sh <X.Y>}
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: Expected an OCP major.minor version, got '$VERSION'" >&2
  exit 1
fi
export VERSION
export INDEX="index-${VERSION}"

CONFIG_DIR="config/downstream"
FBC_YAML="$CONFIG_DIR/applications/fbc.yaml"
OPERATOR_YAML="$CONFIG_DIR/repos/operator.yaml"
INDEX_YAML="$CONFIG_DIR/repos/operator-${INDEX}.yaml"
PRODUCT=$(yq -er '.product' "$CONFIG_DIR/konflux.yaml")
APPLICATION="${PRODUCT}-${INDEX}"

remove_legacy_component() {
  local file="$CONFIG_DIR/repos/operator-index.yaml"
  local has_component updated changes

  has_component=$(yq e '.components | any_c(.name == strenv(INDEX))' "$file")
  if [[ "$has_component" == true ]]; then
    # yq also reformats inline nudges lists. Apply only the component deletions.
    updated=$(yq e 'del(.components[] | select(.name == strenv(INDEX)))' "$file")
    changes=$(diff -w -U0 --label "a/$file" --label "b/$file" "$file" - <<<"$updated") || [[ $? == 1 ]]
    git apply --unidiff-zero <<<"$changes"
  fi
}

update_shared_admissions() {
  local last_index rpa_dir dir file replacement
  # Each release's shared FBC admission is rendered from the last configured index.
  last_index=$(yq -r e '.[].name' "$FBC_YAML" | tail -n 1)
  rpa_dir=$(yq -er '.rpa-dir' "$CONFIG_DIR/konflux.yaml")
  shopt -s nullglob
  for dir in ".konflux/$rpa_dir" ".konflux/${rpa_dir#konflux-release-data/}"; do
    for file in "$dir/$PRODUCT"-*-fbc-{stage,prod}.yaml; do
      if [[ $(head -n 1 "$file") != "# Generated for Konflux Application $APPLICATION by openshift-pipelines/hack. DO NOT EDIT" ]]; then
        continue
      fi
      if [[ -z "$last_index" ]]; then
        git rm -q -- "$file"
      else
        replacement="${PRODUCT}-${last_index}"
        sed -i -e "1s/ $APPLICATION by / $replacement by /" \
          -e "s/^    - ${APPLICATION//./-}-/    - ${replacement//./-}-/" "$file"
      fi
    done
  done
}

retired=$(yq e '(.retired-indexes // []) | any_c(. == strenv(VERSION))' "$OPERATOR_YAML")
if [[ ! -f "$INDEX_YAML" && "$retired" != true ]]; then
  echo "ERROR: Unknown OCP index: $INDEX_YAML" >&2
  exit 1
fi

yq -i e 'del(.[] | select(.name == strenv(INDEX)))' "$FBC_YAML"
remove_legacy_component
if [[ "$retired" != true ]]; then
  yq -i e '.retired-indexes += [strenv(VERSION)]' "$OPERATOR_YAML"
fi
git rm -q --ignore-unmatch -- "$INDEX_YAML"
git rm -qr --ignore-unmatch -- ":(glob).konflux/$PRODUCT/*/$APPLICATION/**"
update_shared_admissions
