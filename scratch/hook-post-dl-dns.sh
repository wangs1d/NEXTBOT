#!/bin/bash
# certbot post-hook: 续期结束后（无论成败）把 dl.nextbot.top 切回 CDN CNAME
echo "post-hook: restoring dl.nextbot.top DNS to CDN CNAME"
node /root/alidns-record.mjs toCNAME || exit 1
