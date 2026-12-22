# Command reference only. Run individual lines from the fork root with Node 24.
# Install the pinned dependencies.
corepack pnpm install --frozen-lockfile
# Check formatting, types, lint and tests.
corepack pnpm exec prettier --check .
corepack pnpm type-check
corepack pnpm lint
corepack pnpm test
# Build the ordinary extension and optional-permission ZIP.
corepack pnpm build
corepack pnpm zip
# Build the first-install Windows ZIP with Native Messaging declared at installation.
WXT_WINDOWS_BRIDGE=1 corepack pnpm zip
# Run the scripted browser checks in Chrome for Testing.
corepack pnpm autorun permission-warnings,shared-browser,jev-settings,jev-loop,panel-chat,panel-run
