#!/usr/bin/env python3
"""Adapt the frontend build's CloudFront template (frontend/dist/organicseoops/frontend-origin-stack.json) to stockholm-1.

The build regenerates that template with the current prerendered-route list in its CloudFront Function, so CI
patches the fresh copy on every frontend deploy instead of keeping a second one in git. Two changes:

- API behaviors (/api, /_allauth, /admin, /static) forward every viewer header except Host. stockholm-1's Caddy
  holds a certificate only for the origin name (backend.organicseoops.transfertakip.com) and itself sets Host to
  the public site for Django.
- Until the founder approves the public pages (frontend/checks/publication-guard.mjs), every response from the
  static origin carries `X-Robots-Tag: noindex, nofollow`. Remove NOINDEX below at launch.

Usage: frontend-stack.py <generated template> <output template>
"""
import json
import sys

ALL_VIEWER_EXCEPT_HOST = 'b689b0a8-53d0-40ab-baf2-68738e2966ac'  # Managed-AllViewerExceptHostHeader
NOINDEX = True

src, dst = sys.argv[1], sys.argv[2]
stack = json.load(open(src))
config = stack['Resources']['FrontendDistribution']['Properties']['DistributionConfig']
api = [b for b in config.get('CacheBehaviors', []) if b.get('TargetOriginId') == 'django-https']
if not api:
    raise SystemExit('no django-https behaviors in the generated template')
for behavior in api:
    behavior['OriginRequestPolicyId'] = ALL_VIEWER_EXCEPT_HOST
if NOINDEX:
    stack['Resources']['NoIndex'] = {
        'Type': 'AWS::CloudFront::ResponseHeadersPolicy',
        'Properties': {'ResponseHeadersPolicyConfig': {
            'Name': {'Fn::Sub': '${AWS::StackName}-noindex'},
            'CustomHeadersConfig': {'Items': [
                {'Header': 'X-Robots-Tag', 'Value': 'noindex, nofollow', 'Override': True}]},
        }},
    }
    if 'ResponseHeadersPolicyId' in config['DefaultCacheBehavior']:
        raise SystemExit('default behavior already has a response headers policy; merge NoIndex into it')
    config['DefaultCacheBehavior']['ResponseHeadersPolicyId'] = {'Ref': 'NoIndex'}
json.dump(stack, open(dst, 'w'), indent=1)
print(f'patched {len(api)} API behaviors{", added noindex" if NOINDEX else ""} -> {dst}')
