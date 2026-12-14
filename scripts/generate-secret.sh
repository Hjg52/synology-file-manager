#!/usr/bin/env sh
# Print a random SESSION_SECRET value.
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64'))"
