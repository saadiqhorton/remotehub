# Finish the Windows check (SAA-340, SAA-352)

These steps need a real Windows password. Type it only into RemoteHub's **Sign in** box in the
browser. Never put it in a file, a command or a message.

A wrong password counts against the Windows account. New Windows 11 installs lock an account
after 10 failed sign-ins for 10 minutes
([Microsoft](https://learn.microsoft.com/en-us/windows/security/identity-protection/account-lockout-policy));
your policy may differ. If a sign-in is refused, check the username before trying again.

## 1. Start a separate test copy

On the computer with Docker, in a **new** folder (not the folder your live RemoteHub runs from):

```sh
git clone -b saa-340-windows-nla https://github.com/saadiqhorton/remotehub.git rh-saa340
cd rh-saa340
export REMOTEHUB_PORT=8390
docker compose -f compose.yaml -f deploy/compose-windows-check.yaml config | grep -E '^name:|rh-saa340_remotehub-data'
```

It must print `name: rh-saa340` and `name: rh-saa340_remotehub-data`. Stop if it does not.

```sh
docker compose -f compose.yaml -f deploy/compose-windows-check.yaml up --build --detach --wait
docker compose -f compose.yaml -f deploy/compose-windows-check.yaml logs remotehub   # setup code
```

Open <http://127.0.0.1:8390> on that computer and create the owner password.

## 2. Connect with the correct password

1. **+ Add computer**: your Windows computer's address and account name. Under **Remote desktop**
   choose **RDP** and enter the same account name as the desktop username (domain only if the
   account has one).
2. Click **Desktop**, then **Connect**. At **Sign in required**, type the Windows password.
3. PASS: the Windows desktop appears and the pane does not show an error.

## 3. Typed marker

1. Open Notepad on the remote desktop and type `rh-saa340 marker`.
2. Save it to the Windows desktop as `rh-saa340.txt`.
3. PASS: the text appears as you type, and the file is there when you next look on that PC.
4. Take a screenshot of the Notepad window. Crop out names and anything private.

## 4. Resize (SAA-352)

1. With Notepad still open, make the browser window smaller, then larger, then its first size.
   Wait about 5 seconds after each and type a word.
2. PASS each time: the Windows screen takes the new size (the taskbar stays at the bottom edge,
   the picture is not just shrunk), typing still works, and the tab never says
   "This computer can’t change its screen size".
3. Click **Capture input**, check the desktop fills the screen, type a word, then press
   Ctrl+Alt+Shift+Escape.
4. Take one screenshot after a resize.

## 5. Record and clean up

Note the Windows edition and version (`winver`) and PASS or FAIL for sections 2 to 4 on
SAA-340. Then remove only this test copy and its saved data:

```sh
docker compose -f compose.yaml -f deploy/compose-windows-check.yaml down -v
```
