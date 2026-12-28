// @vitest-environment jsdom
import { act } from 'react';
import { Routes,Route } from 'react-router-dom';
import { afterEach,it,expect,vi } from 'vitest';
import { TrackerTaskPage } from './TrackerTaskDetail';
import { createFixtures,people } from '../../mocks/fixtures';
import { tasksApi } from '../../utils/api/tasks.api';
import { filesApi } from '../../utils/api/files.api';
import { seasonsApi } from '../../utils/api/seasons.api';
import { historyApi } from '../../utils/api/history.api';
import { ApiError } from '../../utils/api/request';
import { richText,type Comment,type FileRef } from '../../utils/api/contract';
import { mountWorkspace,waitForPage,change,settle,submit,commentAction } from '../../test/workspace';
let page:Awaited<ReturnType<typeof mountWorkspace>>|undefined;
afterEach(async()=>{await page?.cleanup();page=undefined;vi.restoreAllMocks();});
const file:FileRef={file_id:'comment-file',name:'comment-notes.txt',mime_type:'text/plain',size_bytes:18};
async function setup(available=[file]){
 const fixture=createFixtures('chair'),task={...fixture.tasks[0],capabilities:['comment_task'],status:'open' as const};let comments:Comment[]=[];
 const attachmentRefs=(ids:string[])=>ids.map(id=>available.find(item=>item.file_id===id)!);
 vi.spyOn(tasksApi,'get').mockResolvedValue(task);const read=vi.spyOn(tasksApi,'comments').mockImplementation(async()=>({items:structuredClone(comments),next_cursor:null}));vi.spyOn(seasonsApi,'list').mockResolvedValue({items:fixture.seasons,next_cursor:null});vi.spyOn(historyApi,'list').mockResolvedValue({items:[],next_cursor:null});
 const save=vi.spyOn(tasksApi,'comment').mockImplementation(async(id,content,_mentions,ids)=>{const comment:Comment={comment_id:'persisted-comment',revision:1,task_id:id,author:people[1],content,attachments:attachmentRefs(ids??[]),created_at:'2026-10-30T12:00:00Z',updated_at:null,capabilities:['edit_comment']};comments=[comment];return structuredClone(comment);});
 const edit=vi.spyOn(tasksApi,'editComment').mockImplementation(async(_id,content,revision,_mentions,ids)=>{comments=[{...comments[0],revision:revision+1,content,attachments:ids===undefined?comments[0].attachments:attachmentRefs(ids)}];return structuredClone(comments[0]);});
 const taskEdit=vi.spyOn(tasksApi,'update');
 const mount=async()=>{page=await mountWorkspace(<Routes><Route path="/tasks/:id" element={<TrackerTaskPage/>}/></Routes>,{path:`/tasks/${task.task_id}`});await waitForPage(page);};await mount();return{task,save,edit,taskEdit,mount,read};
}
async function upload(chosenFile=file){
 const frame=page!.container.querySelector('[data-markdown-editor="comment"]')!;
 await act(async()=>frame.querySelector<HTMLButtonElement>('[aria-label="Прикрепить файлы к комментарию"]')!.click());await settle();
 const popup=document.querySelector('[data-anchored-popover]')!,input=popup.querySelector<HTMLInputElement>('input[type="file"]')!;
 const blob=new File(['synthetic comment'],chosenFile.name,{type:chosenFile.mime_type});
 await act(async()=>{Object.defineProperty(input,'files',{configurable:true,value:[blob]});input.dispatchEvent(new Event('change',{bubbles:true}));});
 return{frame,popup,blob};
}
it('upload stays in the comment draft, POST binds it, reread renders it and shared editing preserves or explicitly removes it',async()=>{
 const {task,save,edit,taskEdit,mount,read}=await setup();const transfer=vi.spyOn(filesApi,'upload').mockResolvedValue(file);
 const {frame,popup,blob}=await upload();await waitForPage(page!);
 expect(transfer).toHaveBeenCalledWith(blob,{owner_kind:'task',owner_id:task.task_id,purpose:'comment'},expect.any(Function));expect(taskEdit).not.toHaveBeenCalled();
 expect(save).not.toHaveBeenCalled();expect(page!.container.querySelector('[aria-label="Файлы в черновике комментария"]')?.textContent).toContain(file.name);
 await act(async()=>popup.querySelector<HTMLButtonElement>('[aria-label="Закрыть окно"]')!.click());expect(document.querySelector('[data-anchored-popover]')).toBeNull();
 await change(frame.querySelector('textarea')!,'Комментарий с файлом');save.mockRejectedValueOnce(new ApiError('Попробуйте снова',503,'server_error'));
 await submit(frame.closest('form')!);await waitForPage(page!);expect(frame.querySelector('textarea')!.value).toBe('Комментарий с файлом');expect(page!.container.querySelector('[aria-label="Файлы в черновике комментария"]')?.textContent).toContain(file.name);
 await submit(frame.closest('form')!);await waitForPage(page!,()=>!!page!.container.querySelector('article [aria-label="Вложения комментария"]'));
 expect(save).toHaveBeenLastCalledWith(task.task_id,richText('Комментарий с файлом'),[],[file.file_id],expect.stringMatching(/^[0-9a-f-]{36}$/));expect(page!.container.querySelector('[aria-label="Файлы в черновике комментария"]')).toBeNull();
 await page!.cleanup();page=undefined;await mount();
 let article=page!.container.querySelector('article')!;expect(article.querySelector('[aria-label="Вложения комментария"]')?.textContent).toContain(file.name);
 const reads=read.mock.calls.length;await act(async()=>[...page!.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(button=>button.textContent==='Вложения')!.click());await waitForPage(page!);
 expect(page!.container.querySelector('[aria-label="Файлы из комментариев"]')?.textContent).toContain(file.name);expect(read).toHaveBeenCalledTimes(reads);
 await act(async()=>[...page!.container.querySelectorAll<HTMLButtonElement>('[aria-label="Файлы из комментариев"] button')].find(button=>button.textContent==='К комментарию')!.click());await settle();expect(page!.container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Комментарии');

 const openEdit=async()=>{await commentAction(article,'Редактировать');return article.querySelector('[data-markdown-editor="comment"]')!;};
 let editor=await openEdit();await change(editor.querySelector('textarea')!,'Правка другим читателем');await submit(editor.closest('form')!);await waitForPage(page!,()=>!article.querySelector('form'));
 expect(edit).toHaveBeenLastCalledWith('persisted-comment',richText('Правка другим читателем'),1,[],[file.file_id]);
 article=page!.container.querySelector('article')!;editor=await openEdit();await act(async()=>article.querySelector<HTMLButtonElement>(`[aria-label="Убрать файл из комментария: ${file.name}"]`)!.click());await submit(editor.closest('form')!);await waitForPage(page!,()=>!article.querySelector('form'));
 expect(edit).toHaveBeenLastCalledWith('persisted-comment',richText('Правка другим читателем'),2,[],[]);expect(article.querySelector('[aria-label="Вложения комментария"]')).toBeNull();
});
it('a file-only comment is allowed and cannot be sent before the upload finishes',async()=>{
 const {task,save}=await setup();let complete!:(value:FileRef)=>void;vi.spyOn(filesApi,'upload').mockImplementation(()=>new Promise(resolve=>{complete=resolve;}));
 const {frame}=await upload();const button=[...page!.container.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Добавить комментарий')!;
 expect(button.matches(':disabled')).toBe(true);expect(save).not.toHaveBeenCalled();await act(async()=>complete(file));await waitForPage(page!);expect(button.matches(':disabled')).toBe(false);
 await submit(frame.closest('form')!);await waitForPage(page!,()=>!!page!.container.querySelector('article [aria-label="Вложения комментария"]'));
 expect(save).toHaveBeenCalledWith(task.task_id,richText(''),[],[file.file_id],expect.stringMatching(/^[0-9a-f-]{36}$/));
});

const screenshot: FileRef = { file_id: 'file-first', name: 'Скриншот.png', mime_type: 'image/png', size_bytes: 32 };
const photo: FileRef = { file_id: 'file-second', name: 'фото.jpg', mime_type: 'image/jpeg', size_bytes: 32 };
function sendTransfer(input: HTMLElement, type: 'paste' | 'drop', files: File[]) {
 const event = new Event(type, { bubbles: true, cancelable: true });
 Object.defineProperty(event, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: { files, types: ['Files'] } });
 input.dispatchEvent(event);
 return event.defaultPrevented;
}

const pdf: FileRef = { file_id: 'file-pdf', name: 'План.pdf', mime_type: 'application/pdf', size_bytes: 32 };
const html: FileRef = { file_id: 'file-html', name: 'Макет.html', mime_type: 'text/plain', size_bytes: 32 };

it('drops a document onto the comment frame, waits for upload and preserves it when editing', async () => {
  const { task, save, edit } = await setup([pdf, html]);
  let finish!: (file: FileRef) => void;
  const send = vi.spyOn(filesApi, 'upload')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(html);
  const frame = page!.container.querySelector<HTMLElement>('[data-markdown-editor="comment"]')!;
  const form = frame.closest('form')!;
  const documentFile = new File(['%PDF'], pdf.name, { type: pdf.mime_type });
  await act(async () => {
    expect(sendTransfer(frame, 'drop', [documentFile])).toBe(true);
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toEqual({ owner_kind: 'task', owner_id: task.task_id, purpose: 'comment' });
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  expect(frame.querySelector('textarea')!.value).toBe('');
  await act(async () => finish(pdf));
  await submit(form);
  await waitForPage(page!, () => !!page!.container.querySelector('article [aria-label="Вложения комментария"]'));
  expect(save).toHaveBeenCalledWith(task.task_id, richText(''), [], [pdf.file_id], expect.any(String));
  const article = page!.container.querySelector('article')!;
  await commentAction(article, 'Редактировать');
  const input = article.querySelector('textarea')!;
  await change(input, 'Не менять выделенный текст');
  input.setSelectionRange(3, 10);
  await act(async () => {
    sendTransfer(input, 'drop', [new File(['<b>Пример</b>'], html.name, { type: 'text/html' })]);
  });
  expect(input.value).toBe('Не менять выделенный текст');
  expect([input.selectionStart, input.selectionEnd]).toEqual([3, 10]);
  await submit(input.closest('form')!);
  await waitForPage(page!, () => !article.querySelector('form'));
  expect(edit).toHaveBeenCalledWith('persisted-comment', richText('Не менять выделенный текст'), 1, [], [pdf.file_id, html.file_id]);
});

it.each([
  ['', 'Скриншот.png'],
  ['image', 'image.png'],
])('keeps an image dropped without a usable extension (%s) inline', async (name, expected) => {
  await setup([screenshot]);
  const send = vi.spyOn(filesApi, 'upload').mockResolvedValue({ ...screenshot, name: expected });
  const input = page!.container.querySelector<HTMLTextAreaElement>('[data-markdown-editor="comment"] textarea')!;
  await act(async () => {
    sendTransfer(input, 'drop', [new File(['png'], name, { type: 'image/png' })]);
  });
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].name).toBe(expected);
  expect(input.value).toContain(`![${expected}](file:file-first)`);
});

it('drops a mixed batch once, puts only the image in Markdown and keeps valid files on partial failure', async () => {
  const { save } = await setup([pdf, screenshot, html]);
  const send = vi.spyOn(filesApi, 'upload')
    .mockResolvedValueOnce(pdf).mockResolvedValueOnce(screenshot).mockResolvedValueOnce(html);
  const frame = page!.container.querySelector<HTMLElement>('[data-markdown-editor="comment"]')!;
  const input = frame.querySelector('textarea')!;
  await change(input, 'До и после');
  input.setSelectionRange(2, 2);
  await act(async () => {
    expect(sendTransfer(input, 'drop', [])).toBe(false);
    expect(sendTransfer(input, 'drop', [
      new File(['pdf'], pdf.name),
      new File(['png'], screenshot.name, { type: 'image/png' }),
      new File(['svg'], 'bad.svg', { type: 'image/svg+xml' }),
      new File(['html'], html.name, { type: 'text/html' }),
    ])).toBe(true);
  });
  expect(send).toHaveBeenCalledTimes(3);
  expect(input.value).toBe('До\n\n![Скриншот.png](file:file-first)\n\n и после');
  const form = frame.closest('form')!;
  expect(form.textContent).toContain('bad.svg');
  expect(form.textContent).not.toContain('Картинка должна быть');
  await act(async () => form.querySelector<HTMLButtonElement>('[aria-label="Убрать файл из комментария: Макет.html"]')!.click());
  expect(input.value).toContain('file-first');
  await submit(form);
  await waitForPage(page!, () => !!page!.container.querySelector('article img[src="/api/files/file-first/content"]'));
  expect(save.mock.calls[0][3]).toEqual([pdf.file_id, screenshot.file_id]);
});

it('retries a failed dropped document independently of the comment text', async () => {
  const { save } = await setup([pdf]);
  vi.spyOn(filesApi, 'upload')
    .mockRejectedValueOnce(new ApiError('Ошибка загрузки', 503, 'server_error'))
    .mockResolvedValueOnce(pdf);
  const input = page!.container.querySelector<HTMLTextAreaElement>('[data-markdown-editor="comment"] textarea')!;
  const form = input.closest('form')!;
  await act(async () => { sendTransfer(input, 'drop', [new File(['pdf'], pdf.name)]); });
  expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
  await change(input, 'План работы');
  const retry = [...form.querySelectorAll('button')].find(button => button.textContent === 'Повторить')!;
  await act(async () => retry.click());
  await submit(form);
  await waitForPage(page!, () => !!page!.container.querySelector('article [aria-label="Вложения комментария"]'));
  expect(save).toHaveBeenCalledWith(expect.any(String), richText('План работы'), [], [pdf.file_id], expect.any(String));
});

it('pastes and drops separate images in source order, renders bound bytes only, and keeps normal text paste', async () => {
 const { task, save } = await setup([screenshot, photo]);
 let finishFirst!: (file: FileRef) => void;
 const upload = vi.spyOn(filesApi, 'upload').mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; })).mockResolvedValueOnce(photo);
 const frame = page!.container.querySelector('[data-markdown-editor="comment"]')!;
 const input = frame.querySelector('textarea')!;
 const source = 'До\nПосле\n\n![Чужой](file:file-unbound)';
 await change(input, source);
 await act(async () => { expect(sendTransfer(input, 'paste', [])).toBe(false); });
 input.setSelectionRange(2, 2);
 await act(async () => { expect(sendTransfer(input, 'paste', [new File(['png'], '', { type: 'image/png' })])).toBe(true); });
 input.setSelectionRange(input.value.length, input.value.length);
 await act(async () => { expect(sendTransfer(input, 'drop', [new File(['jpg'], photo.name, { type: photo.mime_type })])).toBe(true); });
 // The second image can complete first without reordering either one's position.
 expect(input.value).toContain('(file:file-second)');
 expect(input.value.indexOf('Скриншот.png')).toBeLessThan(input.value.indexOf('После'));
 await act(async () => finishFirst(screenshot));
 expect(input.value).toContain('(file:file-first)');
 expect(upload.mock.calls[0][0].name).toBe(screenshot.name);
 expect(upload.mock.calls[0][1]).toEqual({ owner_kind: 'task', owner_id: task.task_id, purpose: 'comment' });
 await act(async () => frame.querySelector<HTMLButtonElement>('[aria-label="Предпросмотр"]')!.click());
 expect([...frame.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual(['/api/files/file-first/content', '/api/files/file-second/content']);
 expect(frame.textContent).toContain('Картинка недоступна · Чужой');
 await submit(frame.closest('form')!);
 await waitForPage(page!, () => page!.container.querySelectorAll('article img[src^="/api/files/"]').length === 2);
 expect(save.mock.calls[0][3]).toEqual([screenshot.file_id, photo.file_id]);
});

it('allows retrying a failed image independently or removing it together with its Markdown', async () => {
 const { save } = await setup([screenshot, photo]);
 vi.spyOn(filesApi, 'upload').mockRejectedValueOnce(new ApiError('Ошибка загрузки', 503, 'server_error')).mockResolvedValueOnce(screenshot).mockResolvedValueOnce(photo);
 const frame = page!.container.querySelector('[data-markdown-editor="comment"]')!;
 const input = frame.querySelector('textarea')!, form = frame.closest('form')!;
 await change(input, 'Проверка загрузки');
 await act(async () => { sendTransfer(input, 'paste', [new File(['png'], screenshot.name, { type: screenshot.mime_type })]); });
 expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
 expect(save).not.toHaveBeenCalled();
 const retry = [...form.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Повторить')!;
 await act(async () => retry.click());
 expect(input.value).toContain('(file:file-first)');
 await act(async () => { sendTransfer(input, 'drop', [new File(['jpg'], photo.name, { type: photo.mime_type })]); });
 await act(async () => form.querySelector<HTMLButtonElement>('[aria-label="Убрать файл из комментария: фото.jpg"]')!.click());
 expect(input.value).not.toContain('file-second');
 expect(input.value).toContain('Проверка загрузки');
 await submit(form);
 await waitForPage(page!, () => !!page!.container.querySelector('article img[src="/api/files/file-first/content"]'));
 expect(save.mock.calls[0][3]).toEqual([screenshot.file_id]);
});
