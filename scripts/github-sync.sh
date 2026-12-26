#!/bin/sh
# Copies the commit that is checked out to `main` in a GitHub repository, such as `owner/name`.
# The `github-sync` job in origin.ci.ts runs it after each merge. It never forces a push, so commits
# that are only on GitHub make it fail instead of being lost.
#
# The history has private details, so a public repository is refused unless `--allow-public` is passed:
#   sh scripts/github-sync.sh [--allow-public] <owner>/<name>
set -eu

fail() {
  echo "GitHub sync failed: $*" >&2
  exit 1
}

allow_public=false
repo=
for arg in "$@"; do
  case $arg in
    --allow-public) allow_public=true ;;
    -*) fail "unknown option: $arg" ;;
    *)
      if [ -n "$repo" ]; then
        fail "expected one repository, got an extra argument: $arg"
      fi
      repo=$arg
      ;;
  esac
done
if [ -z "$repo" ]; then
  fail "usage: sh scripts/github-sync.sh [--allow-public] <owner>/<name>"
fi

url="git@github.com:$repo.git"
key=${GITHUB_SYNC_KEY-}
unset GITHUB_SYNC_KEY

if [ -z "$key" ]; then
  echo "GitHub sync skipped: there is no key yet. To turn it on, follow \"Copy of main on GitHub\" in the contributing guide."
  exit 0
fi

# Without a login, GitHub answers 200 for a public repository, and 401 for a private or missing one.
status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 --retry 3 \
  "https://github.com/$repo.git/info/refs?service=git-upload-pack") || true
case $status in
  401) ;;
  200)
    if [ "$allow_public" != true ]; then
      fail "$repo is public, and the history has private details. Make it private, or pass --allow-public to copy to a public repository. Nothing was pushed."
    fi
    ;;
  *) fail "couldn't check that $repo is private, because GitHub answered $status. If it was renamed, change its name in origin.ci.ts. Nothing was pushed." ;;
esac

if [ "$(git rev-parse --is-shallow-repository)" != false ]; then
  fail "this checkout doesn't have the full history. Nothing was pushed."
fi

umask 077
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
printf '%s\n' "$key" | tr -d '\r' >"$dir/key"
unset key
if ! ssh-keygen -y -P "" -f "$dir/key" >/dev/null 2>&1; then
  fail "GITHUB_SYNC_KEY isn't a private SSH key without a passphrase. Paste the whole file, with its BEGIN and END lines. Nothing was pushed."
fi

# From https://api.github.com/meta. If GitHub replaces its keys, update these from there.
cat >"$dir/known_hosts" <<'EOF'
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
EOF

# The job can only reach the addresses that github.com had when Origin prepared the run, and GitHub gives a
# different one each minute. So this looks for one that answers, among the current one and some that GitHub
# has long used, and keeps to it. The keys above prove that it's GitHub.
address=
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  current=$(getent ahostsv4 github.com 2>/dev/null | awk '{ print $1; exit }') || true
  address=$(ssh-keyscan -T 5 -t ed25519 $current 140.82.112.3 140.82.112.4 140.82.113.3 140.82.113.4 \
    140.82.114.3 140.82.114.4 2>/dev/null | awk '{ print $1; exit }') || true
  if [ -n "$address" ]; then break; fi
  sleep 5
done
if [ -z "$address" ]; then
  fail "couldn't reach GitHub over SSH. Run the job again, or wait for the next merge, which copies this one too. Nothing was pushed."
fi

export GIT_TERMINAL_PROMPT=0
export GIT_SSH_COMMAND="ssh -F /dev/null -o HostName=$address -o HostKeyAlias=github.com -i $dir/key -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o ConnectTimeout=20 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$dir/known_hosts -o GlobalKnownHostsFile=/dev/null"

commit=$(git rev-parse HEAD)
# Another run can move GitHub's `main` between the check and the push, so a rejected push checks again.
for attempt in 1 2 3; do
  if ! main=$(git ls-remote "$url" refs/heads/main); then
    fail "couldn't read $repo. Check that it exists and has the public half of the key as a deploy key. Nothing was pushed."
  fi
  if [ -n "$main" ]; then
    git fetch --quiet --no-tags "$url" refs/heads/main || fail "couldn't read main from $repo. Nothing was pushed."
    main=$(git rev-parse FETCH_HEAD)
    if git merge-base --is-ancestor "$commit" "$main"; then
      echo "Nothing to copy: main on GitHub is at $main, which includes $commit."
      exit 0
    fi
    if ! git merge-base --is-ancestor "$main" "$commit"; then
      fail "main on GitHub is at $main, which isn't in this repository's main. Someone pushed to GitHub directly, or main was rewritten here. Nothing was pushed."
    fi
  fi
  if git push --quiet "$url" "$commit:refs/heads/main"; then
    echo "Copied $commit to main in $repo."
    exit 0
  fi
  if [ "$attempt" != 3 ]; then sleep 2; fi
done
fail "GitHub refused the push, for the reason above. If the key is read-only, add it again with write access."
