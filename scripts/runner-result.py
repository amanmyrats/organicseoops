"""Prints the last "RESULT: ..." line Claude itself wrote in a runner transcript or stream-json log.

Only assistant text and the final result count, so a RESULT line quoted in a file the session read
(a Log line, review feedback) doesn't end the run; the template inside the prompt is ignored.
Used by scripts/agent-runner.sh (result_of). Same file in cookieask and organicseoops.
"""

import json
import re
import sys

last = ''
try:
    source = open(sys.argv[1], encoding='utf-8', errors='replace')
except (OSError, IndexError):
    sys.exit()
for line in source:
    try:
        event = json.loads(line)
    except ValueError:
        continue
    texts = []
    if event.get('type') == 'assistant':
        for part in (event.get('message') or {}).get('content') or []:
            if isinstance(part, dict) and part.get('type') == 'text':
                texts.append(part.get('text') or '')
    elif event.get('type') == 'result' and isinstance(event.get('result'), str):
        texts.append(event['result'])
    for text in texts:
        for found in re.findall(r'RESULT: [^\n`*]*', text):
            if '<task id>' not in found and 'none - <why>' not in found:
                last = found.strip()
print(last)
