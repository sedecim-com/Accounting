#!/usr/bin/env python3
"""Resolve a single queue candidate and bind its metadata to the tested tree."""
import json
import os
import re
import subprocess

QUERY = """query($branch:String!) {
  repository(owner:"sedecim-com",name:"Accounting") {
    mergeQueue(branch:$branch) { entries(first:1) { nodes {
      position headCommit{oid} baseCommit{oid}
      pullRequest{number title createdAt author{login} headRefOid headRefName baseRefName headRepository{nameWithOwner}}
    } } }
  }
}"""


def check(ok):
    if not ok:
        raise ValueError('Unverified merge group')


def metadata(event, data, sha, repo):
    g = event['merge_group']
    branch = g['base_ref'].removeprefix('refs/heads/')
    check(g['base_ref'] == 'refs/heads/' + branch)
    check(branch == 'claude/next-1-1' and repo.lower() == 'sedecim-com/accounting')
    check(event['action'] == 'checks_requested' and not data.get('errors'))
    entry, = data['data']['repository']['mergeQueue']['entries']['nodes']
    pr = entry['pullRequest']
    check(entry['position'] == 1 and pr['baseRefName'] == branch)
    check(pr['headRepository']['nameWithOwner'].lower() == repo.lower())
    check(sha == g['head_sha'] == entry['headCommit']['oid'])
    check(g['base_sha'] == entry['baseCommit']['oid'])
    for oid in (sha, g['base_sha'], pr['headRefOid']):
        check(re.fullmatch('[0-9a-f]{40}', oid))
    values = dict(BASE_REF=branch, BASE_REPO=repo, HEAD_REPO=repo,
                  HEAD_REF=pr['headRefName'], HEAD_SHA=pr['headRefOid'],
                  PR_TITLE=pr['title'], PR_CREATED_AT=pr['createdAt'], PR_AUTHOR=pr['author']['login'])
    check(all(v and len(v.splitlines()) == 1 and not any(ord(ch)<32 for ch in v) for v in values.values()))
    return values


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


def main():
    with open(os.environ['GITHUB_EVENT_PATH']) as f:
        event = json.load(f)
    group = event['merge_group']
    branch = group['base_ref'].removeprefix('refs/heads/')
    data = json.loads(subprocess.check_output(['gh','api','graphql','-f','query='+QUERY,'-f','branch='+branch]))
    sha = os.environ['GITHUB_SHA']
    values = metadata(event, data, sha, os.environ['GITHUB_REPOSITORY'])
    check(git('rev-parse','HEAD') == sha)
    check(git('rev-parse','origin/'+branch) == group['base_sha'])
    check(git('rev-parse','HEAD^{tree}') == git('merge-tree','--write-tree',group['base_sha'],values['HEAD_SHA']).splitlines()[0])
    with open(os.environ['GITHUB_ENV'], 'a') as out:
        for key, value in values.items():
            print(key+'='+value,file=out)


if __name__ == '__main__':
    main()
