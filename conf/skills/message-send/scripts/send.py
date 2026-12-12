"""One authorized message or an exact receipt query. No network or provider secrets."""
import argparse
import http.client
import json
import re
import socket
import sys


class BusinessSocket(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/business-api.sock')


def exchange(verb, payload):
    if (not isinstance(payload, dict) or set(payload) != {'channel', 'recipient', 'title', 'content'}
            or not all(isinstance(v, str) and v.strip() for v in payload.values())
            or payload['channel'] not in ('EMAIL', 'SMS', 'WECHAT')
            or not re.fullmatch('[A-Za-z0-9_-]{1,64}', payload['recipient'])):
        raise ValueError()
    body = json.dumps({'payload': payload}, ensure_ascii=False, separators=(',', ':')).encode()
    if len(body) > 65536:
        raise ValueError()
    conn = BusinessSocket('localhost', timeout=60)
    try:
        conn.request('POST', '/message-send/' + verb, body, {'Content-Type': 'application/json'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError()
        data = json.load(response)
        if (not isinstance(data, dict) or not re.fullmatch('[0-9a-f]{64}', data.get('operation', ''))
                or data.get('status') not in ('ACCEPTED', 'REJECTED', 'UNKNOWN', 'SENDING', 'UNCONFIGURED', 'EXPIRED')):
            raise ValueError()
        return {k: data[k] for k in ('operation', 'status')}
    finally:
        conn.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('verb', choices=['commit', 'receipt'])
    args = parser.parse_args()
    try:
        print(json.dumps(exchange(args.verb, json.load(sys.stdin))))
    except (ValueError, TypeError, OSError, http.client.HTTPException):
        sys.exit('未取得有效回执，请核对授权。结果不明时仅查询原回执，不要重发。')
