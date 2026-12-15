"""Format a researched dossier or a compact broadcast. No network or state writes."""
import json
import re
import sys
from datetime import date, datetime
from urllib.parse import urlsplit

KINDS = ('onsite-video', 'onsite-photo', 'archive-video', 'archive-photo')


def require(ok, field):
    if not ok:
        raise ValueError(field)


def text(value, limit=None):
    require(isinstance(value, str) and value.strip() == value and value.isprintable()
            and value and (limit is None or len(value) <= limit), 'text')
    return value


def url(value):
    parts = urlsplit(text(value))
    require(parts.scheme == 'https' and parts.hostname and parts.username is None
            and not re.search(r'[\s\\]', value), 'source URL')
    return value


def instant(value):
    value = text(value)
    stamp = datetime.fromisoformat(value[:-1]+'+00:00' if value.endswith('Z') else value)
    require(stamp.tzinfo is not None, 'timestamp needs offset')
    return stamp


def key(value):
    return ''.join(text(value).casefold().split())


def dossier(doc):
    require(doc['searched'] is True, 'incomplete search')
    start, end = instant(doc['from']), instant(doc['until'])
    require(start < end and isinstance(doc['items'], list) and isinstance(doc.get('seen', []), list), 'window or list')
    seen = {key(s) for s in doc.get('seen', [])}
    rows = {}
    for item in doc['items']:
        event = key(item['event'])
        if event in seen or not start <= instant(item['published']) < end:
            continue
        day = date.fromisoformat(item['date']).isoformat()
        require(isinstance(item['sources'], list) and item['sources'] and isinstance(item['assets'], list), 'sources/assets')
        row = rows.setdefault(event, dict(event=item['event'], date=day, published=item['published'],
                                          heading=text(item['heading']), narration=text(item['narration']), sources=[], assets=[]))
        require(row['date'] == day, 'conflicting event dates')
        for source in item['sources']:
            entry = dict(source=text(source['source']), url=url(source['url']), evidence=text(source['evidence']))
            if entry not in row['sources']:
                row['sources'].append(entry)
        for asset in item['assets']:
            require(asset['kind'] in KINDS, 'asset kind')
            entry = dict(kind=asset['kind'], url=url(asset['url']), credit=text(asset['credit']))
            if 'licenseUrl' in asset:
                entry['licenseUrl'] = url(asset['licenseUrl'])
            if entry not in row['assets']:
                row['assets'].append(entry)
        row['assets'].sort(key=lambda a: KINDS.index(a['kind']))
    result = {'from':doc['from'], 'until':doc['until'], 'items':list(rows.values())}
    if rows:
        result.update(title=text(doc['title']), coverTitle=text(doc['coverTitle']))
    return result


def broadcast(data):
    items = []
    if not data['items']:
        return {'items': []}
    require(len(data['items']) <= 60, 'segment count')
    refs = []
    for row in data['items']:
        main = row['sources'][0]
        line = text(row['narration'], 240)
        require(re.fullmatch(r'[\u3400-\u9fff〇，。？！；：“”、（）《》… —]+', line) and re.search('[一-鿿]', line), 'spoken text')
        items.append(dict(date=row['date'], heading=text(row['heading'], 28), narration=line,
                          source=text(main['source'], 48), url=text(main['url'], 500)))
        refs.append(f"{row['date']} {main['source']} {main['url']}")
    require(len('\n'.join(['本视频使用 AI 配音。', *dict.fromkeys(refs), '制作编号：'+'0'*20])) <= 2000, 'references too long')
    return dict(title=text(data['title'], 80), coverTitle=text(data['coverTitle'], 18), items=items)


if __name__ == '__main__':
    try:
        require(sys.argv[1:] in (['broadcast'], ['dossier']), 'mode')
        data = dossier(json.load(sys.stdin.buffer))
        compact = sys.argv[1] == 'broadcast'
        raw = json.dumps(broadcast(data) if compact else data, ensure_ascii=False, separators=(',', ':')).encode()
        require(not compact or len(raw) <= 65536, 'brief too large')
        sys.stdout.buffer.write(raw)
    except (KeyError, ValueError, TypeError, OverflowError) as exc:
        sys.exit(f'Invalid research input: {exc}')
