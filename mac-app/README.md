# Native macOS host

Build from the project root with ./mac-app/build-native-mac-app.sh. The script compiles Swift and the Rust backend (`ots-server`), packages them with the frontend, the synthetic seed and the older Node backend that takes over when the new one fails, and verifies the result. Generated app output is deliberately excluded from the source archive.

Do not replace /Applications/TradeOrderSystem.app or restart a user's application by hand without explicit deployment approval; releases reach installed apps through the in-app updater (AppUpdater.swift, see the root README). Refer to the root README for development-data isolation, prerequisites, secrets, and notification placeholders.
