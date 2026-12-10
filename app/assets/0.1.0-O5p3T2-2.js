var e={version:1,id:`@preview/chuli-cv:0.1.0`,names:{colors:{kind:`value`,value:`(
  accent: rgb("#007fad"),
  inactive: luma(170),
  gradient-init: rgb("#001f3f"),
  gradient-end: rgb("#7fdbff")
)`},"global-text-setting":{kind:`value`,value:`(
  weight: "regular",
  size: 10pt,
)`},vline:{kind:`function`,params:[],block:!1,prints:``},hline:{kind:`function`,params:[],block:!1,prints:``},"dashed-line":{kind:`function`,params:[],block:!1},"letter-signature-style":{kind:`value`,value:`(
  position: right,
  dx: -65%,
  dy: -4%,
)`},"letter-footer-style":{kind:`value`,value:`(
  position: bottom,
  table: (
    columns: (1fr, auto),
    inset: 0pt,
  )
)`},"page-style":{kind:`value`},"body-style":{kind:`value`},"list-style":{kind:`value`,value:`(
  indent: 1em
)`},"header-style":{kind:`value`},"section-style":{kind:`value`,value:`(
  title: (
    size: 16pt,
    weight: "bold",
    font-color: black 
  ),
  margins: (
    top: 3pt,
    right-to-hline: 2pt,
  )
)`},"entry-style":{kind:`value`},"skills-style":{kind:`value`},"language-style":{kind:`value`},"freetime-style":{kind:`value`,value:`(
  columns: (18%, 1fr),
  align: (horizon, right),
  column-gutter: 1pt,
)`},"education-entry-style":{kind:`value`,value:`(
  row-gutter: 4pt,
  column-gutter: 4pt,
  margins: (
    top: 3pt,
    between-logo-and-text: 5pt,
  ),

)`},"footer-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"accent-subtopic-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"regular-text-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"black-topic-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"inactive-ligth-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"italic-text-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"underline-accent-style":{kind:`function`,params:[{name:`str`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{str}`},"render-contact-info":{kind:`function`,params:[{name:`socials`,named:!0,default:`()`}],block:!1},"create-header-info":{kind:`function`,params:[{name:`full-name`,named:!0,default:`[]`,content:!0,role:`text`},{name:`job-title`,named:!0,default:`[]`,content:!0,role:`text`},{name:`socials`,named:!0,default:`()`}],block:!0,prints:`{full-name} {job-title}`},"create-header-avatar":{kind:`function`,params:[{name:`profile-photo`,named:!0,default:`""`,role:`text`}],block:!0,prints:`{profile-photo}`},"create-section-title":{kind:`function`,params:[{name:`title`,positional:!0,required:!0,content:!0,role:`text`}],block:`content`,prints:`{title}`},"render-skills":{kind:`function`,params:[{name:`skills`,named:!0,default:`()`}],block:!1,prints:``},"render-language":{kind:`function`,params:[{name:`nivel`,named:!0,default:`2`}],block:!1,prints:``},cetz:{kind:`module`,from:`@preview/cetz:0.2.2`},"render-activities":{kind:`function`,params:[{name:`slices`,named:!0,default:`()`}]},"render-education-header":{kind:`function`,params:[{name:`title`,positional:!0,required:!0,content:!0,role:`text`},{name:`logo`,positional:!0,required:!0,role:`text`},{name:`company-or-university`,positional:!0,required:!0,role:`text`}],block:!0,prints:`{logo} {title} {company-or-university}`},"render-education-icon-info":{kind:`function`,params:[{name:`date`,named:!0,default:`""`,content:!0,role:`text`},{name:`location`,named:!0,default:`""`,content:!0,role:`text`}],block:!0},"render-entry-icon-info":{kind:`function`,params:[{name:`date`,named:!0,default:`""`,content:!0,role:`text`},{name:`location`,named:!0,default:`""`,content:!0,role:`text`}],block:!1},"render-entry-header":{kind:`function`,params:[{name:`title`,positional:!0,required:!0,content:!0,role:`text`},{name:`company-or-university`,positional:!0,required:!0},{name:`date`,positional:!0,required:!0,content:!0,role:`text`},{name:`location`,positional:!0,required:!0,content:!0,role:`text`}],block:!0},"letter-header":{kind:`function`,params:[{name:`name`,named:!0,default:`"Your Name Here"`,content:!0,role:`text`},{name:`address`,named:!0,default:`"Your Address Here"`,content:!0,role:`text`},{name:`recipientName`,named:!0,default:`"Company Name Here"`,content:!0,role:`text`},{name:`recipientAddress`,named:!0,default:`"Company Address Here"`,content:!0,role:`text`},{name:`date`,named:!0,default:`"Today's Date"`,content:!0,role:`text`},{name:`subject`,named:!0,default:`"Subject: Hey!"`,content:!0,role:`text`}],block:!0,prints:`{name} {address} {recipientName} {recipientAddress} {date} {subject}`},"letter-signature":{kind:`function`,params:[{name:`path`,positional:!0,required:!0,content:!0,role:`text`}],block:!0,prints:`{path}`},"letter-footer":{kind:`function`,params:[{name:`name`,named:!0,default:`"Your Name Here"`,content:!0,role:`text`}],block:!0},"cover-letter":{kind:`function`,params:[{name:`content`,positional:!0,required:!0,role:`text`}],block:!0,prints:`{content}`},cv:{kind:`function`,params:[{name:`content`,positional:!0,required:!0,role:`text`}],block:!0,prints:`{content}`},header:{kind:`function`,params:[{name:`full-name`,named:!0,default:`[]`,content:!0,role:`text`},{name:`job-title`,named:!0,default:`[]`,content:!0,role:`text`},{name:`socials`,named:!0,default:`()`},{name:`profile-picture`,named:!0,default:`""`}],block:!0,prints:`{full-name} {job-title}`},body:{kind:`function`,params:[{name:`content`,positional:!0,required:!0,role:`text`}],block:!0,prints:`{content}`},section:{kind:`function`,params:[{name:`title`,positional:!0,required:!0,content:!0,role:`text`}],block:!0,prints:`{title}`},entry:{kind:`function`,params:[{name:`title`,named:!0,default:`""`,content:!0,role:`text`},{name:`company-or-university`,named:!0,default:`""`},{name:`date`,named:!0,default:`""`,content:!0,role:`text`},{name:`location`,named:!0,default:`""`,content:!0,role:`text`},{name:`logo`,named:!0,default:`""`},{name:`description`,named:!0,default:`()`,content:!0,role:`text`}],block:!0},skill:{kind:`function`,params:[{name:`skills`,named:!0,default:`()`}],block:!0,prints:``},language:{kind:`function`,params:[{name:`name`,named:!0,default:`""`,content:!0,role:`text`},{name:`label`,named:!0,default:`""`,content:!0,role:`text`},{name:`nivel`,named:!0,default:`2`}],block:!0,prints:`{name} {label}`},freetime:{kind:`function`,params:[{name:`name`,named:!0,default:`""`,content:!0,role:`text`},{name:`icon`,named:!0,default:`""`,role:`text`}],block:!0,prints:`{icon} table.hline( stroke: ( paint: colors.inactive, thickness: 1pt, dash: “dashed” ) )`},"education-entry":{kind:`function`,params:[{name:`title`,named:!0,default:`""`,content:!0,role:`text`},{name:`company-or-university`,named:!0,default:`""`},{name:`date`,named:!0,default:`""`,content:!0,role:`text`},{name:`location`,named:!0,default:`""`,content:!0,role:`text`},{name:`logo`,named:!0,default:`""`},{name:`gpa`,named:!0,default:`""`,content:!0,role:`text`},{name:`gpa-total`,named:!0,default:`""`}],block:!0},piechart:{kind:`function`,params:[{name:`activities`,named:!0,default:`()`}],block:!0}},reexports:{"@preview/fontawesome:0.1.0":`*`}};export{e as default};