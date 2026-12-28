"use strict";
// Replace this example.
(async () => {
  await klanker.ready;
  const app = document.getElementById("app");
  let count = await klanker.load("count", 0);

  const title = Object.assign(document.createElement("h1"), { textContent: document.title });
  const button = Object.assign(document.createElement("button"), { className: "main", textContent: String(count) });
  button.onclick = async () => {
    button.textContent = String(++count);
    await klanker.save("count", count);
  };
  app.append(title, button);
})();
