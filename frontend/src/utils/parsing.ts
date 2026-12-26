interface ContactInfo {
  surname: string;
  name: string;
  patronymic: string;
  kkr_name: string;
  group: string;
  residence: string;
  blocks: string;
  phone: string;
  vk: string;
  tg: string;
  email: string;
  education: string;
  photo_url: string;
}

export const parseContent = (content: string): ContactInfo => {
  const lines = content.split('\n');
  const info: ContactInfo = {
    surname: '',
    name: '',
    patronymic: '',
    kkr_name: '',
    group: '',
    residence: '',
    blocks: '',
    phone: '',
    vk: '',
    tg: '',
    email: '',
    education: '',
    photo_url: '',
  };

  const keyMap: Record<string, keyof ContactInfo> = {
    'фамилия': 'surname',
    'имя': 'name',
    'отчество': 'patronymic',
    'ккр': 'kkr_name',
    'группа': 'group',
    'место жительства': 'residence',
    'блоки': 'blocks',
    'телефон': 'phone',
    'вк': 'vk',
    'тг': 'tg',
    'телеграмм': 'tg',
    'почта': 'email',
    'email': 'email',
    'форма обучения': 'education',
    'фото': 'photo_url',
  };

  lines.forEach(line => {
    const parts = line.split(':');
    if (parts.length >= 2) {
      const key = parts[0].trim().toLowerCase();
      const value = parts.slice(1).join(':').trimStart();
      if (keyMap[key]) {
        info[keyMap[key]] = value;
      }
    }
  });

  return info;
};

export const parseProfileUrl = (input: string, prefix: string): string => {
  if (!input) return "";
  let cleanInput = input.trim();

  if (cleanInput.startsWith('@')) {
    cleanInput = cleanInput.slice(1).trim();
  }
  if (cleanInput.startsWith('http://') || cleanInput.startsWith('https://')) {
    return cleanInput;
  }
  cleanInput = cleanInput.replace(/^www\./i, '');

  if (cleanInput.startsWith(prefix)) {
    return `https://${cleanInput}`;
  }
  const separator = prefix.endsWith('/') || cleanInput.startsWith('/') ? '' : '/';
  
  return `https://${prefix}${separator}${cleanInput}`;
};