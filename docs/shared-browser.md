# Local Shared Browser on Windows

The Windows x64 Shared Browser Bridge 1.3.0-rc.1 package includes the Helper, the CLI and cmd2 clients, and the native host. This fork uses Native Messaging revision 1. No remote debugging, HTTP listener or MCP service is required.

## Choose an installation

* Existing unpacked installs should keep their current folder, extension ID and profile. Back up the previous build, use the standard ZIP in the same directory, then reload the extension in the browser's Extensions page. Native Messaging remains optional. To roll back, restore the previous files there and reload. Uninstalling the extension or changing its ID can lose access to browser-managed data. A store installation has a different identity. This package does not import store data.
* The separate Windows ZIP is for a new dedicated Chrome or Edge profile. Native Messaging is declared at install, which may add a browser permission warning. Only use this package for an explicit new installation. The local connection remains disabled until you choose Allow Helper. Use the same absolute unpacked path in both browsers if sharing one host registration.

In Developer mode, Load unpacked, choose the extracted folder containing manifest.json and copy the 32-letter ID. Verify the ID in the panel. In PowerShell from the extracted Windows tools directory run

~~~powershell
$id = Read-Host 'Nanobrowser extension ID'
.\scripts\nanobrowser-host.ps1 -Action Register -ExtensionId $id
.\bin\shared-browser-helper.exe start --local
~~~

Open the side panel on a regular web page with Alt+Shift+N. Click **Disconnected from Helper**, then **Allow Helper**. Approve the optional browser permission on a standard build. The indicator shows **Connected to Helper** after the CLI connects and **Disconnected from Helper** after a disconnect. Open it to check why the connection is inactive. **Waiting for connection** means the browser owns a parked host. If the host was installed later, use Retry. In another terminal run

~~~powershell
.\bin\shared-browser.exe nanobrowser profiles --json
.\bin\shared-browser.exe nanobrowser connect --json
.\bin\shared-browser.exe nanobrowser models list --json
.\bin\shared-browser.exe nanobrowser tabs list --json
~~~

Select by profile UUID, then pin the session and numeric tab ID. The Helper checks a fresh challenge including version, extension ID and route. Profile identity lives in local storage. Session identity survives worker suspension and changes on browser restart. Reopen the panel after a worker or host failure and reconnect. Disconnect parks the host. Disable Helper closes the port. Revoke the registration with the same script and -Action Unregister. No browser starts on a status read.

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
