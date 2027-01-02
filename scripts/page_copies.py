#!/usr/bin/env python3
"""Makes photos as small as a printed page needs. One JSON request per line, one answer per line.

The answer is {"made": false} for a file that is not a picture that opens. It stays as it is.
"""
import json
import os
import sys

from pdf_common import EvidenceProblem, evidence_image


def main():
    for line in sys.stdin:
        request = json.loads(line)
        try:
            data, _ = evidence_image(request["source"])
        except EvidenceProblem:
            made = False
        else:
            part = request["target"] + ".part"
            with open(part, "wb") as handle:
                handle.write(data)
            os.replace(part, request["target"])
            made = True
        print(json.dumps({"made": made}), flush=True)


if __name__ == "__main__":
    main()
