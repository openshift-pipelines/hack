#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT

usage() {
  cat <<'EOF'
Usage:
  hack/eol-version.sh plan <X.Y>
  hack/eol-version.sh prepare <X.Y>
  hack/eol-version.sh rename-branches <X.Y>

Commands:
  plan             Print all local and branch actions without modifying anything.
  prepare          Archive local release files and delete generated Konflux objects.
  rename-branches  Close PRs targeting retiring branches and rename the branches.
EOF
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

validate_version() {
  local version="$1"
  [[ "$version" =~ ^[0-9]+\.[0-9]+$ ]] || die "version must be numeric X.Y, got: $version"
}

read_downstream_config() {
  ORGANIZATION=$(yq -r e '.organization // ""' config/downstream/konflux.yaml)
  PRODUCT=$(yq -r e '.product // ""' config/downstream/konflux.yaml)
  RPA_DIR=$(yq -r e '."rpa-dir" // ""' config/downstream/konflux.yaml)
  CDN_PRODUCT_DIR=$(yq -r e '."cdn-product-dir" // ""' config/downstream/konflux.yaml)

  [[ -n "$ORGANIZATION" ]] || die "organization is missing from config/downstream/konflux.yaml"
  [[ -n "$PRODUCT" ]] || die "product is missing from config/downstream/konflux.yaml"
  [[ -n "$RPA_DIR" ]] || die "rpa-dir is missing from config/downstream/konflux.yaml"
  [[ -n "$CDN_PRODUCT_DIR" ]] || die "cdn-product-dir is missing from config/downstream/konflux.yaml"
}

collect_release_data_files() {
  local version_dir="$1"
  local rpa_path=".konflux/${RPA_DIR}"
  local legacy_rpa_path=".konflux/${RPA_DIR#konflux-release-data/}"
  local cdn_path=".konflux/${CDN_PRODUCT_DIR}"

  if [[ -d "$rpa_path" ]]; then
    while IFS= read -r -d '' file; do
      echo "$file"
    done < <(find "$rpa_path" -maxdepth 1 -type f -name "${PRODUCT}-${version_dir}-*.yaml" -print0)
  fi

  if [[ "$legacy_rpa_path" != "$rpa_path" && -d "$legacy_rpa_path" ]]; then
    while IFS= read -r -d '' file; do
      echo "$file"
    done < <(find "$legacy_rpa_path" -maxdepth 1 -type f -name "${PRODUCT}-${version_dir}-*.yaml" -print0)
  fi

  if [[ -d "$cdn_path" ]]; then
    while IFS= read -r -d '' file; do
      echo "$file"
    done < <(find "$cdn_path" -maxdepth 1 -type f -name "${VERSION}.*.yaml" -print0)
  fi
}

plan_local_files() {
  local version_dir="$1"
  local active_release="config/downstream/releases/${VERSION}.yaml"
  local archived_release="config/downstream/releases/archived/${VERSION}.yaml"
  local release_cr="config/release/${VERSION}"
  local archived_release_cr="config/release/archived/${VERSION}"
  local product_dir=".konflux/${PRODUCT}/${version_dir}"

  if [[ -f "$active_release" && -f "$archived_release" ]]; then
    die "both active and archived release files exist for ${VERSION}"
  fi
  if [[ ! -f "$active_release" && ! -f "$archived_release" ]]; then
    die "release config not found: $active_release"
  fi

  if [[ -f "$active_release" ]]; then
    echo "PLAN: archive ${active_release} -> ${archived_release}"
  else
    echo "NOOP: release already archived at ${archived_release}"
  fi

  if [[ -d "$release_cr" ]]; then
    if [[ -d "$archived_release_cr" ]]; then
      die "both active and archived Release CR directories exist for ${VERSION}"
    fi
    echo "PLAN: archive ${release_cr}/ -> ${archived_release_cr}/"
  else
    echo "NOOP: Release CR directory not found: ${release_cr}"
  fi

  if [[ -d "$product_dir" ]]; then
    echo "PLAN: delete ${product_dir}/"
  else
    echo "NOOP: generated product directory not found: ${product_dir}"
  fi

  local files=()
  mapfile -t files < <(collect_release_data_files "$version_dir" | sort -u)
  if (( ${#files[@]} == 0 )); then
    echo "NOOP: no matching konflux-release-data files found"
  else
    for file in "${files[@]}"; do
      echo "PLAN: delete ${file}"
    done
  fi
}

prepare_local_files() {
  local version_dir="$1"
  local active_release="config/downstream/releases/${VERSION}.yaml"
  local archived_release="config/downstream/releases/archived/${VERSION}.yaml"
  local release_cr="config/release/${VERSION}"
  local archived_release_cr="config/release/archived/${VERSION}"
  local product_dir=".konflux/${PRODUCT}/${version_dir}"

  if [[ -f "$active_release" && -f "$archived_release" ]]; then
    die "both active and archived release files exist for ${VERSION}"
  fi
  if [[ ! -f "$active_release" && ! -f "$archived_release" ]]; then
    die "release config not found: $active_release"
  fi

  if [[ -f "$active_release" ]]; then
    mkdir -p "$(dirname "$archived_release")"
    mv "$active_release" "$archived_release"
    echo "DONE: archived ${active_release} -> ${archived_release}"
  else
    echo "NOOP: release already archived at ${archived_release}"
  fi

  if [[ -d "$release_cr" ]]; then
    if [[ -d "$archived_release_cr" ]]; then
      die "both active and archived Release CR directories exist for ${VERSION}"
    fi
    mkdir -p "$(dirname "$archived_release_cr")"
    mv "$release_cr" "$archived_release_cr"
    echo "DONE: archived ${release_cr}/ -> ${archived_release_cr}/"
  else
    echo "NOOP: Release CR directory not found: ${release_cr}"
  fi

  if [[ -d "$product_dir" ]]; then
    rm -rf "$product_dir"
    echo "DONE: deleted ${product_dir}/"
  else
    echo "NOOP: generated product directory not found: ${product_dir}"
  fi

  local files=()
  mapfile -t files < <(collect_release_data_files "$version_dir" | sort -u)
  if (( ${#files[@]} == 0 )); then
    echo "NOOP: no matching konflux-release-data files found"
  else
    for file in "${files[@]}"; do
      rm -f "$file"
      echo "DONE: deleted ${file}"
    done
  fi
}

github_resource_exists() {
  local endpoint="$1"
  local output

  if output=$(gh api "$endpoint" 2>&1); then
    return 0
  fi

  if [[ "$output" == *"Not Found"* ]] ||
    [[ "$output" == *"Branch not found"* ]] ||
    [[ "$output" == *'"status":"404"'* ]] ||
    [[ "$output" == *'"status": "404"'* ]]; then
    return 1
  fi

  echo "ERROR: unable to check ${endpoint}: ${output}" >&2
  return 2
}

branch_exists() {
  local repo="$1"
  local branch="$2"
  github_resource_exists "repos/${repo}/git/ref/heads/${branch}"
}

repository_exists() {
  local repo="$1"
  github_resource_exists "repos/${repo}"
}

close_open_pull_requests() {
  local repo="$1"
  local branch="$2"
  local apply="$3"
  local pull_requests
  local pull_request_numbers=()
  local pull_request
  local endpoint
  local open_base

  if ! pull_requests=$(gh api --method GET "repos/${repo}/pulls" --paginate \
    -f state=open -f "base=${branch}" -f per_page=100 --jq '.[].number'); then
    echo "FAILED: unable to list open pull requests for ${repo}:${branch}"
    return 1
  fi
  if [[ -n "$pull_requests" ]]; then
    mapfile -t pull_request_numbers <<< "$pull_requests"
  fi

  for pull_request in "${pull_request_numbers[@]}"; do
    if [[ "$apply" != true ]]; then
      echo "PLAN: close ${repo}#${pull_request} (base ${branch})"
      continue
    fi
    endpoint="repos/${repo}/pulls/${pull_request}"
    if ! open_base=$(gh api "$endpoint" --jq 'select(.state == "open") | .base.ref'); then
      echo "FAILED: unable to check ${repo}#${pull_request}"
      return 1
    fi
    if [[ "$open_base" != "$branch" ]]; then
      echo "SKIP: ${repo}#${pull_request} is no longer open against ${branch}"
      continue
    fi
    if ! gh api --method PATCH "$endpoint" -f state=closed --silent; then
      echo "FAILED: unable to close ${repo}#${pull_request} (base ${branch})"
      return 1
    fi
    echo "DONE: closed ${repo}#${pull_request} (base ${branch})"
  done
}

rename_downstream_branches() {
  local apply="$1"
  local source_branch="release-v${VERSION}.x"
  local target_branch="x-release-v${VERSION}.x"
  local repository_list
  local repos=()
  local repo
  local source_exists
  local target_exists
  local renamed=0
  local completed=0
  local skipped=0
  local failures=0
  local status

  if ! repository_list=$(yq -N e '.repo // .name' config/downstream/repos/*.yaml); then
    die "unable to read downstream repositories"
  fi
  if ! repository_list=$(printf '%s\n' "$repository_list" | sort -u); then
    die "unable to sort downstream repositories"
  fi
  if [[ -z "$repository_list" ]]; then
    die "no downstream repositories found"
  fi
  mapfile -t repos <<< "$repository_list"

  for repo in "${repos[@]}"; do
    source_exists=false
    target_exists=false

    if repository_exists "${ORGANIZATION}/${repo}"; then
      :
    else
      status=$?
      if (( status == 1 )); then
        echo "FAILED: repository ${ORGANIZATION}/${repo} not found"
      else
        echo "FAILED: unable to check repository ${ORGANIZATION}/${repo}"
      fi
      ((failures += 1))
      continue
    fi

    if branch_exists "${ORGANIZATION}/${repo}" "$source_branch"; then
      source_exists=true
    else
      status=$?
      if (( status != 1 )); then
        echo "FAILED: unable to check ${ORGANIZATION}/${repo} branch ${source_branch}"
        ((failures += 1))
        continue
      fi
    fi

    if branch_exists "${ORGANIZATION}/${repo}" "$target_branch"; then
      target_exists=true
    else
      status=$?
      if (( status != 1 )); then
        echo "FAILED: unable to check ${ORGANIZATION}/${repo} branch ${target_branch}"
        ((failures += 1))
        continue
      fi
    fi

    if [[ "$source_exists" == true && "$target_exists" == true ]]; then
      echo "CONFLICT: ${ORGANIZATION}/${repo} has both ${source_branch} and ${target_branch}"
      ((failures += 1))
      continue
    fi

    if [[ "$source_exists" == true ]]; then
      if ! close_open_pull_requests "${ORGANIZATION}/${repo}" "$source_branch" "$apply"; then
        ((failures += 1))
        continue
      fi
      if [[ "$apply" != true ]]; then
        echo "PLAN: rename ${ORGANIZATION}/${repo} ${source_branch} -> ${target_branch}"
        ((renamed += 1))
        continue
      fi
      if ! gh api --method POST "repos/${ORGANIZATION}/${repo}/branches/${source_branch}/rename" \
        -f "new_name=${target_branch}" >/dev/null; then
        echo "FAILED: renaming ${ORGANIZATION}/${repo} ${source_branch} -> ${target_branch}"
        ((failures += 1))
        continue
      fi
      echo "DONE: renamed ${ORGANIZATION}/${repo} ${source_branch} -> ${target_branch}"
      ((renamed += 1))
      # GitHub can still be retargeting PRs when the rename request returns.
      if ! close_open_pull_requests "${ORGANIZATION}/${repo}" "$source_branch" true; then
        ((failures += 1))
        continue
      fi
    elif [[ "$target_exists" != true ]]; then
      echo "NOOP: ${ORGANIZATION}/${repo} has neither ${source_branch} nor ${target_branch}"
      ((skipped += 1))
      continue
    fi

    if ! close_open_pull_requests "${ORGANIZATION}/${repo}" "$target_branch" "$apply"; then
      ((failures += 1))
      continue
    fi
    if [[ "$target_exists" == true ]]; then
      echo "COMPLETE: ${ORGANIZATION}/${repo} already uses ${target_branch}"
      ((completed += 1))
    fi
  done

  echo "SUMMARY: ${#repos[@]} repositories, ${renamed} renamed/planned, ${completed} complete, ${skipped} no-op, ${failures} failed/conflict"
  (( failures == 0 )) || return 1
}

main() {
  local command="${1:-}"
  if [[ $# -lt 1 ]]; then
    usage >&2
    exit 2
  fi
  shift

  case "$command" in
    plan|prepare|rename-branches)
      [[ $# -eq 1 ]] || die "usage: hack/eol-version.sh ${command} <X.Y>"
      VERSION="$1"
      validate_version "$VERSION"
      require_command yq
      cd "$ROOT"
      read_downstream_config
      ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown command: $command"
      ;;
  esac

  local version_dir=""
  if [[ -n "${VERSION:-}" ]]; then
    version_dir="${VERSION//./-}"
  fi

  case "$command" in
    plan)
      require_command gh
      plan_local_files "$version_dir"
      rename_downstream_branches false
      ;;
    prepare)
      plan_local_files "$version_dir"
      prepare_local_files "$version_dir"
      ;;
    rename-branches)
      require_command gh
      rename_downstream_branches true
      ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
