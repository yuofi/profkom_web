import { useState, useMemo } from 'react';
import { Icon } from '../Icon';
import { Avatar } from '../Avatar/Avatar';
import styles from './ContactChip.module.css';
import { parseContent } from '../../utils/parsing';
import { useNarrowScreen } from '../../utils/hooks/useNarrowScreen';
import { CardLabel } from '../CardLabel/CardLabel';
import type { IconName } from '../icons';
import { isBackdropClick, useModalDialog } from '../Workspace/useModalDialog';
import { personName } from '../../utils/personName';

export function ContactChip({ initialContent }: { initialContent: string }) {
  const [isOpen, setOpen] = useState(false);
  const dialog = useModalDialog(isOpen);
  const info = useMemo(() => parseContent(initialContent), [initialContent]);
  const fullName = `${info.surname} ${info.name} ${info.patronymic}`.trim();
  const isMobile = useNarrowScreen();

  const renderField = (label: string, value: string, iconName: IconName) => {
    return value ? (
      <div className={styles.fieldView}>
        <Icon name={iconName} size={20} className={styles.fieldIcon} aria-hidden="true" />
        <div className={styles.fieldContent}>
          <span className={styles.label}>{label}</span>
          <span className={styles.value}>{value}</span>
        </div>
      </div>
    ) : null;
  };

  return (
    <>
      <div className={styles.chip} onClick={() => setOpen(true)}>
        <Avatar src={info.photo_url} size={isMobile ? 50 : 80} mode="disable" alt="" />
        <div className={styles.chipInfo}>
          <button type="button" className={styles.chipText} aria-haspopup="dialog" aria-expanded={isOpen}>
            {fullName || 'ФИО'} {info.group ? `(${info.group})` : ''}
          </button>
          <div className={styles.chipTags}>
            {info.blocks.length > 0 && info.blocks.split(",").map(block => (
              <CardLabel variant="tertiary" fontSize={12} key={block}>{block}</CardLabel>
            ))}
          </div>
        </div>
      </div>

      {isOpen && (
        <dialog ref={dialog} className={styles.modalContent} aria-label={fullName ? `Контакт: ${fullName}` : 'Контакт'}
          onCancel={(event) => { event.preventDefault(); setOpen(false); }}
          onClick={(event) => { event.stopPropagation(); if (isBackdropClick(event)) setOpen(false); }}>
            <div className={styles.modalBody}>
              <div className={styles.avatarSection}>
                <Avatar src={info.photo_url} size={100} name={personName(info)} />
              </div>

              <div className={styles.row}>
                {renderField('Имя', info.name, 'person')}
                {renderField('Фамилия', info.surname, 'person')}
              </div>
              {renderField('Отчество', info.patronymic, 'person')}
              {renderField('Имя в таблице ККР', info.kkr_name, 'badge')}
              {renderField('Номер группы', info.group, 'groups')}
              <div className={styles.row}>
                {renderField('Место жительства', info.residence, 'home')}
                {renderField('Форма обучения', info.education, 'school')}
              </div>
              {renderField('Блоки', info.blocks, 'layers')}
              {renderField('Телефон', info.phone, 'call')}
              <div className={styles.row}>
                {renderField('ВК', info.vk, 'share')}
                {renderField('Telegram', info.tg, 'send')}
              </div>
              {renderField('Почта', info.email, 'mail')}
            </div>
        </dialog>
      )}
    </>
  );
}
