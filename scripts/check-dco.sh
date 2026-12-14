#!/usr/bin/env bash
# Every non-merge commit in <base>..<head> must carry a "Signed-off-by: Name <email>" trailer whose
# e-mail is the commit's author or committer (Developer Certificate of Origin).
#   scripts/check-dco.sh <base> <head>
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: scripts/check-dco.sh <base> <head>" >&2
  exit 2
fi

commits=$(git rev-list --no-merges "$1..$2")
missing=0
for commit in $commits; do
  signed=$(git show -s --format='%(trailers:key=Signed-off-by,valueonly,unfold)' "$commit" |
    sed -n 's/.*<\([^<>]*\)>[[:space:]]*$/\1/p' | tr '[:upper:]' '[:lower:]')
  ok=0
  for email in $(git show -s --format='%ae%n%ce' "$commit" | tr '[:upper:]' '[:lower:]'); do
    if printf '%s\n' "$signed" | grep -Fxq -- "$email"; then ok=1; fi
  done
  if [ "$ok" -eq 0 ]; then
    git show -s --format='Not signed off by its author: %h %s (%an <%ae>)' "$commit"
    missing=$((missing + 1))
  fi
done

if [ "$missing" -gt 0 ]; then
  cat <<'EOF'

Sign-off means you agree to the Developer Certificate of Origin: https://developercertificate.org
Add it with the e-mail address of your commits, then push again with --force-with-lease:
  git commit --amend -s --no-edit      # the last commit
  git rebase --signoff <base>          # all commits of the branch
EOF
  exit 1
fi
echo "All commits are signed off."
