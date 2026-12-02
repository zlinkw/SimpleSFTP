import base64,contextlib,io,json,sys,tarfile
script=base64.b64decode(sys.argv[1]).decode('utf8')
out=io.BytesIO()
stream=io.TextIOWrapper(out,encoding='utf8',write_through=True)
with contextlib.redirect_stdout(stream):
    exec(compile(script,'<download-script>','exec'),{})
stream.flush()
data=out.getvalue()
if sys.argv[2]=='archive':
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as archive:
        result=[{'path':member.name,'sizeBytes':member.size,'kind':'file'} for member in archive.getmembers() if member.isfile()]
else:
    result=json.loads(data.decode('utf8'))
sys.__stdout__.buffer.write((json.dumps(result,ensure_ascii=False)+'\n').encode('utf8'))
