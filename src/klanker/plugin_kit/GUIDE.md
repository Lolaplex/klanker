# Building a Klanker plugin

A plugin is a small app in its own window inside Klanker, on phone and computer.
Your draft folder holds a working one. Change it into what the person wants. The
guide is complete; you need not look into Klanker's own code.

    plugin.json        name, icon, and the tools of server/main.py
    dist/index.html    the page (loads app.css, klanker.js, app.js)
    dist/app.js        your code: plain JavaScript, no build step
    dist/app.css       your style; keep the colour variables, they follow Klanker
    dist/klanker.js    the way to Klanker; read its head, do not change it
    server/main.py     only with --program: files, programs, network

Rules of the window
- No inline scripts, no addresses on the internet, no localStorage. Everything
  it needs lies in dist/. Pictures may also be data: URLs.
- The app belongs to the person: it is there on all their computers with what it
  saved. A file may be up to 1 MB.
- Save with klanker.save, read with klanker.load. Anything the person typed must
  still be there after closing the window.
- Put text from outside or from the person on the page with textContent, never
  innerHTML.
- It should look like a page of Klanker, not like a page inside it: no frame, no
  title bar, no logo of its own. app.css already has the type, buttons
  (.main, .danger), fields, .card, .list, .row and .empty. Use them first.
- It must work at 360 px width and with a finger. Handle empty lists and errors.
- Write the texts in the person's language.

plugin.json
- icon.value is one of: activity, book-open, calendar, globe, layout-grid, mail,
  map, mic, monitor, pen-tool, terminal.
- Raise version with every change.
- With --program: each function in TOOLS also needs a line in "provides",
  {"id": "<plugin id>.<name>", "tool": "<name>"}. Use the Python standard
  library. Ask for nothing dangerous; the person agrees to the program once and
  again after every change. Secrets never go into these files: name them in
  "server": {"env": {"MY_KEY": "${MY_KEY}"}} and the person stores them in
  Klanker's settings.

When it is done
1. Call mcp.plugin.save. If it names problems, fix them and save again.
2. Tell the person in one or two sentences what it does, and that they add it
   in the Workbench. You cannot add it yourself.
Saving clears the draft folder. mcp.plugin.open brings it back for a change.
