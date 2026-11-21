"""Read one archive job through this execution's authenticated domain socket."""
import argparse
import http.client
import json
import socket

class Connection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect('/business-api.sock')

def read_job(job_id, connection):
    try:
        connection.request('POST', '/archive-jobs/lookup', json.dumps({'jobId': job_id}),
                           {'Content-Type': 'application/json'})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError('未取得典籍维护单（HTTP %d）' % response.status)
        return json.load(response)
    finally:
        connection.close()

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('job_id')
    args = parser.parse_args()
    print(json.dumps(read_job(args.job_id, Connection('localhost', timeout=15)), ensure_ascii=False))
