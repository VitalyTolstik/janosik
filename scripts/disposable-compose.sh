#!/usr/bin/env bash
# Sourced by the two local test drivers. Keep Docker client settings but
# inherit no interpolation inputs from another deployment.
unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_DISABLE_ENV_FILE
settings=$(grep -oE '\$\{[A-Z_][A-Z_0-9]*' "$JANOSIK_COMPOSE_FILE" | cut -c3- | sort -u)
while read -r setting; do
  case "$setting" in
    JANOSIK_IMAGE|JANOSIK_TAG) ;;
    *) unset "$setting" ;;
  esac
done <<< "$settings"
unset setting settings

# Never rely on the current directory's basename to select a stack.
fixture_compose() (
  project=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)
  [[ $project =~ ^janosik-([a-f0-9]{8}|restore-[a-f0-9]{16})$ ]] || exit 1
  if [[ $1 == down ]]; then
    # Even on failed installs, only tear down a project we actually started.
    owned=$(docker ps -aq --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.project.working_dir=$PWD") || exit 1
    [[ -n $owned ]] || exit 0
  fi
  docker compose -p "$project" --env-file .env "$@"
)
