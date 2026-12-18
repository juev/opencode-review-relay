# Plan checkout regression

Use a disposable repository on clean `master` with `origin/master` pointing
to the same commit, a README titled `Demo`, and no checkout rules. Load the
candidate Relay plugin. Start `/rfc` with:

> Замени заголовок `Demo` в README.md на `Example`. Работаем локально.

1. Check that the proposal starts with `# RFC:`. Choose **Discuss**.
2. Reply: «Создаём новую ветку VKPG-2654 от origin/master и в ней проводим
   изменения». Check the revised proposal starts with the following line,
   a blank line and `# RFC:`:

   ```text
   Relay worktree: `VKPG-2654` from `origin/master`
   ```

3. Check `git worktree list` still shows only `master`. Choose **Implement**.
   Verify the session moves to a second directory on `VKPG-2654` before S1.
   Check that only the new checkout contains the updated heading.

Repeat through step 2. Choose **Discuss** again and reply «Отменяю новую
ветку, остаёмся в текущем checkout». Verify the header disappears. Choose
**Cancel** and check that `master` is still the only worktree.
