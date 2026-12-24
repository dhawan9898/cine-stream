"""python3 -I device-tests/read-log.py JOB_LOG OUT_DIR: writes the report and screenshots found in a job log."""
import base64, os, re, sys

log, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
chunks = []
for line in open(log, encoding="utf-8", errors="replace"):
    line = re.sub(r"^\ufeff?\d{4}-\d\d-\d\dT[\d:.]+Z ", "", line.rstrip("\r\n"))
    if line.startswith("@@D "):
        chunks.append(line[4:])
    elif line in ("@@REPORT", "@@FILE"):
        chunks = []
    elif line.startswith("@@END "):
        name = os.path.basename(line[6:])
        with open(os.path.join(out, name), "wb") as f:
            f.write(base64.b64decode("".join(chunks)))
        chunks = []
        print(name)
