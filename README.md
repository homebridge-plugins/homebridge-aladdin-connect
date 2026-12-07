# homebridge-aladdin-connect

[![NPM Version](https://img.shields.io/npm/v/@homebridge-plugins/homebridge-aladdin-connect.svg)](https://www.npmjs.com/package/@homebridge-plugins/homebridge-aladdin-connect)
[![verified-by-homebridge](https://badgen.net/badge/homebridge/verified/purple)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

# Homebridge Platform Plugin

[Genie Aladdin Connect](https://www.geniecompany.com/aladdin-connect-by-genie) plugin for
[Homebridge](https://github.com/homebridge/homebridge).

## Configuration

```json
"platforms": [{
  "platform": "GenieAladdinConnect",
  "name": "Garage Door",
  "username": "<email>",
  "password": "<password>"
}]
```

### Keeping your password private

Instead of `password`, you can give `passwordFile`: the full path of a file holding only your Aladdin Connect password (`~/` means the home folder of the user Homebridge runs as). It keeps the password out of `config.json`, the settings page and Homebridge backups. For example, as the user Homebridge runs as:

```sh
mkdir -p ~/.secrets && chmod 700 ~/.secrets
(umask 077; read -rs -p 'Aladdin Connect password: ' p; echo; printf '%s' "$p" > ~/.secrets/aladdin-password; unset p)
```

```json
"platforms": [{
  "platform": "GenieAladdinConnect",
  "name": "Garage Door",
  "username": "<email>",
  "passwordFile": "~/.secrets/aladdin-password"
}]
```

- The file is read at each login, so a corrected file works without a restart. Spaces and line endings around the password are ignored (Aladdin Connect passwords can't start or end with a space).
- When `passwordFile` is set it is always used. If it is missing, empty or unreadable, the plugin logs an error and doesn't log in; it never falls back to `password`, which would hide the mistake.
- The plugin warns when every user of the computer can read the file, with the `chmod 600` to fix it. A file shared only with the Homebridge user's group (mode 640) is fine.

### Remembering the login

The plugin keeps Genie's refresh token across restarts in `.aladdin-connect-login.json` in the Homebridge storage folder, readable only by the user Homebridge runs as. A restart then refreshes the login instead of sending the password again; the password is only sent when that token runs out (after 30 days with Cognito's default settings) or Genie ends the login. The file never contains the password, but the refresh token in it gives access to the account until it runs out, and like everything in the storage folder it is included in Homebridge backups. This is on by default; set `rememberLogin` to `false` to turn it off: the file is removed and the plugin logs in with the password at every start, as before.
