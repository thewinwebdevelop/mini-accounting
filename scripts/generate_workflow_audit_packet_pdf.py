#!/usr/bin/env python3
import argparse
import json
import os

from pdf_common import build_audit_packet_with_annexes


def build_packet(payload, form_path, raw_dir, output_path, groups=None):
    return build_audit_packet_with_annexes(output_path, payload, raw_dir, form_path, groups)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--payload", required=True)
    parser.add_argument("--form", required=True)
    parser.add_argument("--raw-dir", required=True)
    parser.add_argument("--annexes", type=json.loads)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    with open(args.payload, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    os.makedirs(os.path.dirname(args.output), exist_ok=True)
    metadata = build_packet(payload, args.form, args.raw_dir, args.output, args.annexes)
    result = {
        "name": os.path.basename(args.output),
        "path": f"pdf/{os.path.basename(args.output)}",
        "absolutePath": args.output,
        "size": os.path.getsize(args.output),
        **metadata,
    }
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
