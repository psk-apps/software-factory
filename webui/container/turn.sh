#!/usr/bin/env bash
# Ein Lauf im Container: Arbeitsordner vorbereiten und Claude Code starten. Der Arbeitsordner (/work) bleibt zwischen
# den Läufen erhalten: kein neues Klonen, keine neue Installation, Claude setzt die Sitzung fort (RESUME).
# Erwartet: REPO BRANCH BASE PHASE MODEL GH_TOKEN CLAUDE_CODE_OAUTH_TOKEN (oder ANTHROPIC_API_KEY), optional RESUME
set -euo pipefail
say() { echo "[sfw] $*" >&2; }
: "${REPO:?}" "${BRANCH:?}" "${BASE:?}" "${PHASE:?}"
MODEL="${MODEL:-opus}"

mkdir -p "$HOME/.claude/skills"
[ -d /factory/workflows/starter-kit/skills ] && cp -r /factory/workflows/starter-kit/skills/. "$HOME/.claude/skills/" || true
gh auth setup-git >/dev/null
GH_LOGIN=$(gh api user --jq .login); GH_ID=$(gh api user --jq .id)
git config --global user.name "$GH_LOGIN (Software Factory WebUI)"
git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com"

cd /work
if [ ! -d repo/.git ]; then say "Klone $REPO"; gh repo clone "$REPO" repo -- --quiet; fi
cd repo
git fetch --quiet origin
if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  git checkout --quiet "$BRANCH"
  if [ "$PHASE" = "accept" ]; then git reset --quiet --hard "origin/$BRANCH" && git clean -ffdxq; fi   # Abnahme: genau der gepushte Stand
elif git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null 2>&1; then
  git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
else
  git checkout --quiet -B "$BRANCH" "origin/$BASE"
fi
export FACTORY_DEFAULT_BRANCH="$BASE" FACTORY_WORK=/work

# Abhängigkeiten nur installieren, wenn sich .factory/setup.json geändert hat (spart bei jedem Folgelauf Minuten)
if [ "$PHASE" != "spec" ] && [ "$PHASE" != "chat" ] && [ -f .factory/setup.json ]; then
  HASH=$(sha1sum .factory/setup.json | cut -c1-12)
  if [ ! -f "/work/.installed-$HASH" ]; then
    INSTALL=$(jq -r '.install // empty' .factory/setup.json)
    if [ -n "$INSTALL" ]; then say "Installiere Abhängigkeiten"; bash -lc "$INSTALL" > /work/setup.log 2>&1 && touch "/work/.installed-$HASH" || say "Installation fehlgeschlagen (siehe /work/setup.log)"; fi
  fi
fi

say "Claude startet ($MODEL, $PHASE)"
ARGS=(-p "$(cat /work/prompt.md)" --append-system-prompt-file /sfw/playbook.md --model "$MODEL"
      --dangerously-skip-permissions --output-format stream-json --verbose --include-partial-messages)
[ -n "${RESUME:-}" ] && ARGS+=(--resume "$RESUME")
exec claude "${ARGS[@]}" 2>/work/claude.err
