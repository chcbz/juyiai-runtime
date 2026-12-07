"""Only send tool documents to the authenticated local execution socket."""
import base64
import argparse
import http.client
import json
import socket
import sys


class Local(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/business-api.sock')


def exchange(verb, payload, connection):
    try:
        if verb not in ('commit', 'lookup', 'receipt') or not isinstance(payload, dict):
            raise ValueError('工具操作或输入格式无效')
        connection.request('POST', '/quick-tools/' + verb,
                           json.dumps({'payload': payload}, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
                           {'Content-Type': 'application/json; charset=utf-8'})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError('工具操作未确认（HTTP %d）' % response.status)
        return json.load(response)
    finally:
        connection.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('verb', choices=['lookup', 'commit', 'receipt', 'qrcode'])
    parser.add_argument('--output', help='二维码文件名（仅 qrcode，禁止覆盖）')
    args = parser.parse_args()
    if args.verb == 'qrcode':
        if not args.output:
            parser.error('必须指定输出文件')
        code = json.load(sys.stdin)['code']
        image = exchange('lookup', {'code': code, 'format': 'wxacode'}, Local('localhost', timeout=15))
        if image.get('code') != code or image.get('mime') not in ('image/png', 'image/jpeg'):
            raise ValueError('微信未返回可用的小程序码')
        content = base64.b64decode(image['base64'], validate=True)
        with open(args.output, 'xb') as output:
            output.write(content)
        print(json.dumps({'code': code, 'mime': image['mime'], 'bytes': len(content)}))
        sys.exit(0)
    print(json.dumps(exchange(args.verb, json.load(sys.stdin), Local('localhost', timeout=15)), ensure_ascii=False))
