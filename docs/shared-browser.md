# Local Shared Browser on Windows

Nanobrowser 0.3.3 pairs with Windows x64 Shared Browser Bridge 1.3.0-rc.3. The package includes the Helper, the CLI and cmd2 clients, and the native host. This fork uses Native Messaging revision 1. No remote debugging, HTTP listener or MCP service is required.

## Choose an installation

* **Standard ZIP** keeps Native Messaging optional. For an existing manual installation, back up the previous build and keep its absolute path, browser profile and extension ID. Replace the extension files and reload the original card on the Extensions page. To roll back, restore the previous files there and reload. Uninstalling the extension or changing its ID can lose access to browser-managed data. A store installation has a different identity. This package does not import store data.
* **Windows ZIP** declares Native Messaging at install, which may add a browser permission warning. Use a dedicated Chrome or Edge profile. Only authorize an installation path trusted by every profile loading it. Each profile has its own switch and route. Preserve the binding file and absolute path when updating a bound installation.

In Developer mode, choose Load unpacked, select the folder containing manifest.json and copy the 32-letter extension ID. From the extracted Windows tools directory, run the commands for your package in PowerShell.

### Windows installation with automatic connection

Check the installer, local host and exact extension folder before authorizing access. The following command authorizes the local Helper to access chats, manage models and keys, and run tasks in profiles that use this installation.

~~~powershell
$id = Read-Host 'Nanobrowser extension ID'
$dir = Read-Host 'Absolute path of the unpacked Windows extension'
.\scripts\nanobrowser-host.ps1 -Action Register -ExtensionId $id -ExtensionDirectory $dir -AuthorizeAutoConnect
.\bin\shared-browser-helper.exe start --local
~~~

If already loaded, reload the extension once on the Extensions page to pick up the binding. An installation bound before first load can connect on first startup. The worker checks the binding at startup and on every new native port. The side panel can stay closed. Opening the browser, restarting the worker or reloading the extension restores the connection. The host handles Helper restarts. A native port failure triggers up to three delayed retries.

The installer writes `shared-browser-binding.json` beside manifest.json. It contains a format version, local host name, extension ID and public key. The extension checks a fresh nonce and signed messages in sequence on each port. An absent, malformed or mismatched binding keeps the Windows connection off. A previously bound profile refuses an unsigned manual connection. Reauthorize using the trusted installer and reload to repair a binding.

### Standard installation with manual permission

~~~powershell
$id = Read-Host 'Nanobrowser extension ID'
.\scripts\nanobrowser-host.ps1 -Action Register -ExtensionId $id
.\bin\shared-browser-helper.exe start --local
~~~

Open **Settings → General → Shared Browser**, turn on **Helper connection** and approve the optional permission. In another terminal run

~~~powershell
.\bin\shared-browser.exe nanobrowser profiles --json
.\bin\shared-browser.exe nanobrowser connect --json
.\bin\shared-browser.exe nanobrowser models list --json
.\bin\shared-browser.exe nanobrowser tabs list --json
~~~

### Status and control

Select by profile UUID, then pin the session and numeric tab ID. The Helper checks a fresh challenge including version, extension ID and route. Profile identity lives in local storage. Session identity survives worker suspension and changes on browser restart. No browser starts on a status read.

The side panel shows **Connected to Helper** or **Disconnected from Helper**. Click the indicator to see identifiers and the reason for an inactive connection. **Waiting for connection** means the extension is waiting for the local handshake. In either package, turning off **Helper connection** under **Settings → General → Shared Browser** closes the port and prevents automatic reconnection for that profile, including after a browser restart. A previous explicit off choice takes precedence over installer authorization. Use Retry in Settings after fixing an unavailable host. To revoke the host registration, use the same script with -Action Unregister.

## Scope and persistence

The worker sends only the allowlisted commands to the same RunManager as the sidebar. One agent runs per chat. A task ID denotes one run. A new message usually starts another run in the same chat. Status, events and results use that run ID. Approval and user steps remain in the sidebar. On interruption, inspect the conversation before continuing. No automatic resend occurs. The latest 256 mutation receipts can be queried by the original request UUID. Treat unknown or evicted receipts as unresolved.

Configure a tool-capable provider in Settings or through the paired client. In this build the Helper can write or clear keys in your profile. Check the provider, URL, profile and session before entering a key. Use a private interactive terminal and the hidden prompt. Do not put keys in arguments, shell history, URLs or chat text. The CLI stores the key in the extension's existing local key store. It is not an encrypted vault.

~~~powershell
$cli = '.\bin\shared-browser.exe'
& $cli nanobrowser providers list --json
& $cli nanobrowser providers add --provider local-demo --kind openai-compatible --base-url http://127.0.0.1:1234/v1 --json
& $cli nanobrowser models add --provider local-demo --model demo --json
& $cli nanobrowser models list --json
~~~

For an authorized service use `providers token --provider ID` and enter the key only at the prompt. Use `providers clear-token --provider ID` before changing a keyed endpoint or removing that provider. The Settings page reflects the changes. These commands never probe a provider. A real task or an explicit test in Settings can incur charges.

For independent Windows testing build with WXT_NANO_CANDIDATE=1 and WXT_WINDOWS_BRIDGE=1. This ZIP uses com.yuxiaoli.nanobrowser.candidate. Start the registration script, browser, Helper and clients with SHARED_BROWSER_NANO_CANDIDATE=1 and a separate SHARED_BROWSER_PIPE_INSTANCE. Production builds and registration keep the regular host name.

The agent role is the single conversation model. The optional Jev decision model uses its existing TypeSafe configuration. Fast and capable select existing targets when Jev routing is enabled. The compatibility outcome planner selects capable. There is no separate planner or executor process. Changing a selection never enables Jev or grants access.

Use the normal build commands in the README. For a fresh Windows ZIP in PowerShell run

~~~powershell
$env:WXT_WINDOWS_BRIDGE='1'
corepack pnpm zip
Remove-Item Env:WXT_WINDOWS_BRIDGE
~~~

See the [privacy notice](../PRIVACY.md) for the trust boundary. The local client is privileged. Never grant this access to an untrusted installation.
