"""Offline synthetic fixtures only. No shell, tools, model, inherited HOME or API credentials."""
import ctypes
import hashlib
import json
import os
import re
import socket
import stat
import sys


def require(ok):
    if not ok:
        raise ValueError('invalid synthetic case')


def seal():
    # bwrap gives this process a private network namespace. Additionally refuse
    # even loopback, local IPC, new processes and namespace changes before data.
    lib = ctypes.CDLL('libseccomp.so.2')
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))
    require(ctx.value and not os.path.exists('/proc') and not os.path.exists('/home'))
    for name in ('socket', 'socketpair', 'connect', 'clone', 'clone3', 'execve', 'execveat',
                 'mount', 'unshare', 'setns', 'io_uring_setup', 'ptrace'):
        nr = lib.seccomp_syscall_resolve_name(name.encode())
        require(nr >= 0 and lib.seccomp_rule_add(ctx, 0x50001, nr, 0) == 0)
    require(lib.seccomp_load(ctx) == 0)
    lib.seccomp_release(ctx)
    try:
        socket.socket()
    except PermissionError:
        return
    raise RuntimeError('isolation unavailable')


def send(obj):
    print(json.dumps(obj, ensure_ascii=False, separators=(',', ':')), flush=True)


def unique(items):
    obj = dict(items)
    require(len(obj) == len(items))
    return obj


def parse(txt):
    return json.loads(txt, object_pairs_hook=unique)


def check_shape(ctx):
    # Reject a mismatched template, read domain or retained port before any
    # material is downloaded. These are fixture capabilities, not user policy.
    plans = {
        'notice:1': ({'base': 'card', 'change': 'card'}, {'notice', 'basis'}),
        'campaign:1': ({'social': 'draft', 'shots': 'timeline'}, {'social', 'shots'}),
        'campaign-trio:1': ({'social': 'draft', 'shots': 'timeline', 'questions': 'answers'},
                            {'faq', 'social', 'shots'}),
    }
    work, ports = plans[ctx['template']]
    final = ctx['kind'] == 'FINAL'
    require(final == (ctx['nodeId'] == 'merge'))
    kinds = [r['kind'] for r in ctx['inputManifest']]
    kept = {r['port'] for r in ctx['retained']}
    expected = ports if final else {work[ctx['nodeId']]}
    require(expected == set(ctx['outputPorts']) | kept)
    require(kinds.count('UPSTREAM') == (len(work) if final else 0))
    if ctx['template'] == 'notice:1':
        require(not kept and (final or 'INSTRUCTION' not in kinds) and kinds.count('SOURCE') == (0 if final else 1))
    else:
        require(1 <= kinds.count('SOURCE') <= 2 and 'DECISION' not in kinds)


def mount(refs):
    require(os.statvfs('/inputs').f_flag & os.ST_RDONLY)
    require(sorted(os.listdir('/inputs')) == [r['refId'] for r in refs])
    data = {}
    for ref in refs:
        name = ref['refId']
        with open('/inputs/' + name, 'rb') as f:
            meta = os.fstat(f.fileno())
            require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1 and meta.st_size <= 32768)
            payload = f.read(32769)
        require(str(len(payload)) == ref['byteLength'] and hashlib.sha256(payload).hexdigest() == ref['sha256'])
        data[name] = payload.decode('utf-8')
    return data


def provenance(field, ids, decision, reason):
    return dict(fieldId=field, sourceRefIds=sorted(set(ids)), decision=decision, reason=reason)


def extract(node, ref, text):
    # Narrow, extractive test vocabulary: neither prompts nor unknown text (in
    # particular the per-source privacy canary) are ever copied into a card.
    card = []
    for field, pattern in [('time', r'(?<!\d)(?:[01]\d|2[0-3]):[0-5]\d(?!\d)'),
                           ('location', r'[A-Z] *厅'), ('bring', '纸质书'), ('registration', '报名码')]:
        match = re.search(pattern, text)
        if not match:
            continue
        kind = 'BASE' if node == 'base' else 'CONFIRMED'
        if re.match(r'\s*待定', text[match.end():]):
            kind = 'TENTATIVE'
        elif '新增' in text[max(0, match.start()-3):match.start()]:
            kind = 'ADDITION'
        start = len(text[:match.start()].encode())
        card.append(dict(fieldId=field, kind=kind, value=match.group(), refId=ref,
                         startByte=start, endByte=start + len(match.group().encode())))
    require(card)
    card.sort(key=lambda r: r['fieldId'])
    return {'card': card}, [provenance(r['fieldId'], [ref], 'KEEP', '原文摘录') for r in card]


def merge_notice(upstream, decisions, reword):
    require(len(upstream) == 2)
    fields = {}
    for ref, raw in upstream.items():
        card = parse(raw)
        require(isinstance(card, list) and 0 < len(card) <= 32)
        seen = set()
        for r in card:
            require(set(r) == {'fieldId','kind','value','refId','startByte','endByte'})
            name = r['fieldId']
            require(name not in seen and 0 < len(r['value']) <= 256 and
                    r['kind'] in ('BASE','CONFIRMED','ADDITION','TENTATIVE') and
                    0 <= r['startByte'] < r['endByte'] <= 32768)
            seen.add(name)
            fields.setdefault(name, []).append((ref, r))
    chosen = {d['fieldId']: d for d in decisions}
    require(chosen.keys() <= fields.keys())
    values, evidence = {}, []
    for name, options in sorted(fields.items()):
        refs = [ref for ref, _ in options]
        explicit = [r['value'] for _, r in options if r['kind'] in ('CONFIRMED','ADDITION')]
        if name in chosen:
            value = chosen[name]['value']
            require(set(chosen[name]['sourceRefIds']) <= set(refs) and value in [r['value'] for _, r in options])
            reason = '用户裁决'
        else:
            require(not any(r['kind'] == 'TENTATIVE' for _, r in options))
            candidates = set(explicit or [r['value'] for _, r in options])
            require(len(candidates) == 1)
            value = candidates.pop()
            reason = '确认变更' if explicit else '未变更'
        replaced = any(r['kind'] == 'BASE' and r['value'] != value for _, r in options)
        values[name] = value
        evidence.append(provenance(name, refs, 'REPLACE' if replaced else 'KEEP', reason))
    require(set(values) <= {'time','location','bring','registration'})
    heading = '活动安排：' if reword else '活动通知：'
    notice = heading + '，'.join(values[k] for k in ['time','location','bring','registration'] if k in values) + '。'
    require(len(notice) <= 120)
    basis = '\n'.join(f"{e['fieldId']}：{values[e['fieldId']]}（{e['reason']}）" for e in evidence)
    if reword:
        basis = '活动安排依据：\n' + basis
    return {'basis': basis, 'notice': notice}, evidence


def revision_targets(ctx, instructions):
    # One normalized instruction per ref. Never interpret free text, or let a
    # merge-only instruction change an upstream draft. Check before admission.
    directives = {'调整统一措辞': 'merge'}
    if ctx['template'] in ('campaign:1', 'campaign-trio:1'):
        directives.update({'分镜：改为户外场景': 'shots', '调整分镜': 'shots',
                           '只改分镜：增加户外场景': 'shots', '调整社群': 'social'})
    if ctx['template'] == 'campaign-trio:1':
        directives['调整答疑'] = 'faq'
    targets = {directives[i] for i in instructions}
    if ctx['kind'] == 'WORK':
        target = 'faq' if ctx['nodeId'] == 'questions' else ctx['nodeId']
        require('merge' not in targets and (not targets or target in targets))
    else:
        require(targets <= {'merge', *ctx['outputPorts']})
    return targets


def campaign(ctx, sources, upstream, targets):
    trio = ctx['template'] == 'campaign-trio:1'
    brief = '\n'.join(sources.values())
    date = re.search(r'\d{1,2} *月 *\d{1,2} *日', brief)
    require(date and all(x in brief for x in ['轻便折叠水杯','预约入口见群公告','未定价']))
    day = date.group()
    timeline = [dict(startMs=0, endMs=15000, visual='折叠水杯展开', caption=day + '预告'),
                dict(startMs=15000, endMs=30000, visual='轻便折叠水杯', caption='预约入口见群公告')]
    drafts = {'draft': day + '预告：轻便折叠水杯，预约入口见群公告。', 'timeline': timeline,
              'answers': '问：价格？答：未定价。问：如何预约？答：预约入口见群公告。'}
    revisions = {'draft': '群友们，' + day + '轻便折叠水杯预告来了！预约入口见群公告。',
                 'timeline': [dict(row, visual='户外：' + row['visual']) for row in timeline],
                 'answers': '问：如何预约轻便折叠水杯？答：预约入口见群公告。问：售价是多少？答：未定价。'}
    ports = {'social': 'draft', 'shots': 'timeline'}
    if trio:
        ports['faq'] = 'answers'
    if ctx['kind'] == 'WORK':
        port = ctx['outputPorts'][0]
        value = revisions[port] if targets else drafts[port]
        return {port: value}, [provenance('brief', sources, 'KEEP', '共同简报')]
    reword = 'merge' in targets
    # FINAL may have no instruction, or a previous edit on another port. Only
    # accept the exact supported upstream values, never infer roles from ref IDs.
    resolved = [parse(v) if v.startswith('[') else v for v in upstream.values()]
    for target, port in ports.items():
        if revisions[port] in resolved:
            drafts[port] = revisions[port]
        require(drafts[port] in resolved and (target not in targets or drafts[port] == revisions[port]))
    # RETAINED is the already verified original delivery, not a draft to render
    # or compare with today's wording. It stays out of the output manifest.
    final = {}
    for port in ctx['outputPorts']:
        if port == 'shots':
            prefix = '新品预告｜特写：' if reword else '特写：'
            final[port] = [dict(row, visual=prefix + row['visual']) for row in drafts['timeline']]
        else:
            prefix = '新品预告｜' if reword else {'social': '新品快讯｜', 'faq': '预约答疑｜'}[port]
            final[port] = prefix + drafts[ports[port]]
    return final, [
        provenance('brief', sources, 'KEEP', '共同简报'), provenance('drafts', upstream, 'KEEP', '统一核对')]


def main():
    seal()
    send({'ready': True})
    ctx = parse(input())
    check_shape(ctx)
    send({'supported': True})
    require(input() == 'MOUNT')
    refs = ctx['inputManifest']
    content = mount(refs)
    targets = revision_targets(ctx, (content[r['refId']] for r in refs if r['kind'] == 'INSTRUCTION'))
    send({'mountedRefs': refs})
    require(input() == 'START')
    def group(kind):
        return {r['refId']: content[r['refId']] for r in refs if r['kind'] == kind}
    sources, upstream = group('SOURCE'), group('UPSTREAM')
    choices = [parse(v) for v in group('DECISION').values()]
    if ctx['template'] == 'notice:1':
        if ctx['kind'] == 'WORK':
            require(ctx['nodeId'] in ('base','change') and len(sources) == 1)
            outputs, fields = extract(ctx['nodeId'], *next(iter(sources.items())))
        else:
            require(not sources)
            outputs, fields = merge_notice(upstream, choices[0] if choices else [], 'merge' in targets)
    else:
        require(ctx['template'] in ('campaign:1','campaign-trio:1') and not choices)
        outputs, fields = campaign(ctx, sources, upstream, targets)
    require(sorted(outputs) == ctx['outputPorts'])
    send(dict(outputs=outputs, fieldMap=fields))


if __name__ == '__main__':
    main()
